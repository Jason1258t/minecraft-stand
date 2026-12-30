/** Самостоятельная последовательная очередь. Только служба меняет состояние; Unix socket — единый control API. */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ArtifactStore } from './store.mjs';
import { handleArtifacts } from './control-v1.mjs';
import { planRetention } from './retention.mjs';
import { createPool } from './pool.mjs';
import { makeSlot, reason, requirements, order, worldOwner } from './slot.mjs';
import { changeControl, nextJob, orderedQueue } from './dispatch.mjs';
import { jobClosure } from './bundle.mjs';
import { checkIdentity } from './contract.mjs';
import { checkJob } from './job.mjs';
import { collectReportFiles, openReports } from './reports.mjs';
import { digest } from './passport.mjs';
import { installedIdentity } from './identity.mjs';
import { processIdentity, processAlive, recordProcess } from './process-identity.mjs';
import { createHistory } from './history.mjs';
import { workerRequest } from './queue-client.mjs';

export const QUEUE_ID = /^stand-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TERMINAL = new Set(['done', 'error', 'cancelled']);
const LOG_BYTES = 2 * 1024 * 1024;
const LOG_LINE_CHARS = 1000;
const LOG_TAIL_MAX = 400;
const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const now = () => new Date().toISOString();
const readJSON = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
async function saveJSON(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(tmp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, file);
    const parent = await fs.open(path.dirname(file), 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
async function bodyJSON(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('Запрос worker слишком большой');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function existing(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function serveQueue({
  root,
  worker,
  socket = path.join(root, 'worker.sock'),
  signal,
  clientOwner,
  acquireSlot,
}) {
  // Точка запуска задаётся локальным владельцем службы, никогда не декларацией задания.
  if (clientOwner) {
    if (worker?.pool || worker?.slot) throw new Error('Для клиента требуется выделенная очередь');
    if (
      !/^[a-f0-9]{64}$/.test(clientOwner.ref) ||
      !path.isAbsolute(clientOwner.entry) ||
      typeof acquireSlot !== 'function'
    )
      throw new Error('Нет привязки исполнителя и слота');
    clientOwner = Object.freeze({ ref: clientOwner.ref, entry: clientOwner.entry });
  }
  root = path.resolve(root);
  socket = path.resolve(socket);
  if (Buffer.byteLength(socket) > 100) throw new Error('Путь Unix socket должен быть короче 101 байта');
  if (
    !Number.isSafeInteger(worker?.memoryMiB) ||
    worker.memoryMiB < 1 ||
    !Array.isArray(worker.capabilities) ||
    worker.capabilities.some((c) => typeof c !== 'string')
  )
    throw new Error('Некорректная конфигурация ресурсов worker');
  const jobsRoot = path.join(root, 'jobs');
  await fs.mkdir(jobsRoot, { recursive: true, mode: 0o700 });
  const store = new ArtifactStore(path.join(root, 'store'));
  await store.init();
  const reports = await openReports(root);
  const dispatcher = await installedIdentity();
  // Диспетчер не запускает игру. При восстановлении сохраняем закреплённые версии слотов и деклараций.
  const identity = worker.pool?.runner ? checkIdentity(worker.pool.runner, 'pool.runner') : dispatcher;
  worker = { ...worker, identity: { ...identity, protocolVersion: 1 } };
  const controlFile = path.join(root, 'dispatch.json');
  let control = (await existing(controlFile))
    ? await readJSON(controlFile)
    : { revision: 0, paused: false, priority: {}, lease: null };
  let leaseTimer, admissionTimer;
  const jobs = new Map(),
    keys = new Map();
  const changes = new EventEmitter();
  changes.setMaxListeners(0);
  let serialWork = Promise.resolve(),
    active = null,
    pumping = null,
    stopping = false,
    ready = false,
    wakeStop = null,
    lastNumber = 0;
  const serial = (fn) => {
    const task = serialWork.then(fn);
    serialWork = task.catch(() => {});
    return task;
  };
  const dir = (id) => {
    if (!QUEUE_ID.test(id)) throw new Error('Некорректный id задания');
    return path.join(jobsRoot, id);
  };
  const get = (id) => {
    const job = jobs.get(id);
    if (!job) throw new Error(`Нет задания ${id}`);
    return job;
  };
  const persist = (job) => saveJSON(path.join(dir(job.id), 'job.json'), job);
  const notify = () => changes.emit('change');
  const response = (reply, value, status = 200) => {
    if (!reply.destroyed && !reply.writableEnded) {
      reply.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      reply.end(JSON.stringify(value));
    }
  };
  const raw = (reply, bytes, { type = 'application/octet-stream', name = null } = {}) => {
    if (reply.destroyed || reply.writableEnded) return;
    const headers = {
      'Content-Type': type,
      'Content-Length': bytes.length,
      'X-Content-Type-Options': 'nosniff',
    };
    if (name) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    reply.writeHead(200, headers);
    reply.end(bytes);
  };
  if (worker.pool && worker.slot) throw new Error('Выберите одну роль очереди');
  const slot = worker.slot ? await makeSlot(root, worker, jobs) : null;
  const slotInfo = async () => ({
    ...(await slot(
      [...jobs.values()].some((j) => !TERMINAL.has(j.state)),
      control.paused || !!control.lease || stopping,
    )),
    identity,
  });
  const pool = worker.pool
    ? createPool({
        nodes: worker.pool.nodes,
        dispatcher,
        jobs,
        identity,
        store,
        control: () => control,
        serial,
        persist,
        notify,
        stopping: () => stopping,
      })
    : null;
  const current = () => pool?.running()[0]?.id ?? active?.job.id ?? null;
  const view = async (job, since = 0) => ({
    job: { ...job },
    events: (job.events ?? []).filter((e) => e.seq > since),
    seq: job.seq ?? 0,
    position: job.state === 'queued' ? orderedQueue(jobs, control).findIndex((j) => j.id === job.id) + 1 : 0,
  });
  const recordOutput = (job, runId) => {
    if (typeof runId !== 'string' || !runId.startsWith(`${job.name}-`) || /[/\\]/.test(runId) || runId.includes('..'))
      throw new Error('Неверный runId исполнителя');
    job.runId = runId;
    job.output = path.join(dir(job.id), 'results', runId);
  };
  const childRun = (job) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        job.privateClient
          ? [clientOwner.entry, root, job.id]
          : [
              CLI,
              'run',
              job.ref.sha256,
              '--store',
              store.root,
              '--work',
              path.join(dir(job.id), 'work'),
              '--out',
              path.join(dir(job.id), 'results'),
              '--worker',
              path.join(root, 'worker.json'),
              '--watch-stdin',
            ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      active = { job, child };
      // Сохраняем identity до обработки следующего управляющего запроса.
      try {
        if (!Number.isSafeInteger(child.pid)) throw new Error('Не удалось создать процесс исполнителя');
        recordProcess(path.join(dir(job.id), 'runner.json'), child.pid);
      } catch (error) {
        child.stdin.end();
        job.launchError = error.message;
      }
      if (job.cancelRequested || stopping || job.launchError) child.stdin.end();
      else child.stdin.write('START\n');
      child.stdin.on('error', () => {});
      let stdout = '',
        stderr = '',
        pending = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 16 * 1024 * 1024) {
          job.launchError = 'Слишком большой ответ исполнителя';
          stdout = '';
          child.stdin.end();
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-65536);
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop().slice(-65536);
        for (const line of lines) {
          try {
            const event = JSON.parse(line);
            if (!Number.isSafeInteger(event.seq) || !event.stage) continue;
            recordOutput(job, event.runId);
            job.seq = event.seq;
            job.stage = event.stage;
            job.events = [...(job.events ?? []), event].slice(-100);
            notify();
          } catch {
            /* Диагностика, не событие. */
          }
        }
      });
      child.on('error', (error) => {
        job.launchError = error.message;
      });
      child.on('close', (code, sig) => {
        let result = null;
        try {
          result = JSON.parse(stdout.trim());
        } catch {
          /* Ошибка до создания результата. */
        }
        resolve({
          code,
          signal: sig,
          result,
          error: job.launchError ?? (result ? null : stderr.trim() || `Исполнитель завершён: ${code ?? sig}`),
        });
      });
    });
  /**
   * Отчёт о задании: имя, timestamp, решение модели и итог приёмки, рядом — файлы задания.
   * Отчёт не влияет на исход задания: ошибка сборки отчёта пишется в журнал worker.
   */
  const formReport = async (job) => {
    if (!TERMINAL.has(job.state)) return null;
    const existing = reports.byJob(job.id);
    if (existing) return existing;
    const declaration = await store.json(job.ref).catch(() => null);
    const files = await collectReportFiles({ output: job.output, declaration, store });
    const report = await reports.add({
      id: job.id,
      createdAt: Date.now(),
      name: String(declaration?.report?.name ?? job.name ?? job.id).slice(0, 200),
      decision: String(declaration?.report?.decision ?? job.note ?? ''),
      verdict: job.verdict ?? 'unknown',
      jobId: job.id,
      author: String(job.by ?? ''),
      job: {
        id: job.id,
        name: job.name,
        by: job.by,
        note: job.note,
        state: job.state,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
        ref: job.ref,
      },
      steps: (declaration?.steps ?? job.steps ?? []).map((step) => ({ id: step.id, kind: step.kind })),
      files,
    });
    await serial(async () => {
      job.report = report.id;
      await persist(job);
      notify();
    });
    return report;
  };
  const pump = async () => {
    while (!stopping) {
      const job = await serial(async () => {
        const next = nextJob(jobs, control);
        if (!next) return null;
        if (slot) {
          const info = await slotInfo().catch(() => null);
          if (!info) {
            next.waiting = 'Нет свежего сигнала';
            return null;
          }
          const declaration = checkJob(await store.json(next.ref));
          const need = requirements(declaration, next.ref);
          need.owner = worldOwner(declaration, jobs, null);
          const denied = reason({ ...info, busy: false }, need);
          if (denied) {
            next.waiting = denied;
            return null;
          }
        }
        const patch = { state: 'running', startedAt: now(), ...(slot ? { waiting: null } : {}) };
        await persist({ ...next, ...patch });
        Object.assign(next, patch);
        notify();
        return next;
      });
      if (!job) return;
      // Не держим serial в ожидании open. Закрытое задание после перезапуска не уходит в обычный CLI.
      let outcome, release;
      try {
        if (Boolean(job.privateClient) !== (clientOwner?.ref === job.ref.sha256))
          throw new Error('Изменилась привязка клиента');
        if (acquireSlot) {
          release = acquireSlot(job.id);
          if (typeof release !== 'function') throw new Error('Не получен эксклюзивный слот');
        }
        outcome = await childRun(job);
      } catch (error) {
        outcome = { error: error.message };
      } finally {
        release?.();
      }
      await serial(async () => {
        if (outcome.result?.result && outcome.result.output) {
          recordOutput(job, outcome.result.result.runId);
          job.verdict = outcome.result.result.verdict;
          job.resultFile = path.join(job.output, 'result.json');
          if (slot)
            job.worlds = (outcome.result.result.steps ?? [])
              .filter((s) => s.outputs?.world)
              .map((s) => ({ step: s.step, sha256: s.outputs.world.sha256 }));
        }
        const patch = {
          state: job.cancelRequested || stopping ? 'cancelled' : outcome.error ? 'error' : 'done',
          error: outcome.error,
          finishedAt: now(),
          code: outcome.code,
          signal: outcome.signal,
          verdict: job.cancelRequested || stopping || outcome.error ? 'failed' : (job.verdict ?? 'unknown'),
        };
        await persist({ ...job, ...patch });
        Object.assign(job, patch);
        active = null;
        await settleLease();
        notify();
      });
      // Отчёт собирается вне serial: копирование файлов не задерживает управление очередью.
      await formReport(job).catch((error) => {
        process.stderr.write(`Отчёт ${job.id} не собран: ${error.message}\n`);
      });
    }
  };
  const kick = () => {
    if (pool) return pool.kick();
    if (pumping || stopping) return;
    clearTimeout(admissionTimer);
    pumping = pump()
      .catch((error) => {
        stopping = true;
        process.stderr.write(`Ошибка очереди: ${error.message}\n`);
        notify();
        wakeStop?.();
      })
      .finally(() => {
        pumping = null;
        if (!stopping && nextJob(jobs, control)) {
          if (slot) admissionTimer = setTimeout(kick, 1500);
          else kick();
        }
      });
  };
  const submit = async (spec, retryOf = null) =>
    serial(async () => {
      if (stopping) throw new Error('Worker останавливается');
      if (typeof spec.key !== 'string' || !spec.key.trim() || spec.key.length > 200)
        throw new Error('Нужен ключ запроса длиной 1…200 символов');
      if (slot && (retryOf || !QUEUE_ID.test(spec.id) || spec.key !== spec.id))
        throw new Error('Слот принимает только выдачу диспетчера');
      const ref = retryOf ? get(retryOf).ref : spec.ref;
      const requestHash = digest({
        ...(pool ? { peer: spec.peer ?? null } : {}),
        ref,
        retryOf,
        note: String(spec.note ?? '').slice(0, 300),
        by: String(spec.by ?? '').slice(0, 60),
      });
      const previous = keys.get(spec.key);
      if (previous) {
        if (previous.requestHash !== requestHash) throw new Error('Ключ запроса уже связан с другими входами');
        return view(previous);
      }
      if (
        retryOf &&
        (!TERMINAL.has(get(retryOf).state) || (get(retryOf).state === 'done' && get(retryOf).verdict === 'passed'))
      )
        throw new Error('Повтор разрешён только для окончательно проваленного или отменённого задания');
      if (pool && retryOf && get(retryOf).peer !== (spec.peer ?? null))
        throw new Error('Повтор требует того же владельца');
      if (pool && retryOf && [...jobs.values()].some((j) => j.retryOf === retryOf))
        throw new Error('Повтор уже выдан. Сверьте дочернее задание');
      const declaration = checkJob(await store.json(ref));
      if (declaration.runner.sha256 !== identity.sha256 || declaration.runner.version !== identity.version)
        throw new Error('Нужна другая установленная версия runner');
      await jobClosure(declaration, store, { remoteWorld: !!pool });
      if (!pool && !slot && declaration.steps.some((s) => s.world?.fromJob))
        throw new Error('Продолжение требует пула');
      const need = pool || slot ? requirements(declaration, ref) : null;
      if (need) need.owner = worldOwner(declaration, jobs, pool ? spec.peer : null);
      if (slot) {
        const info = await slotInfo();
        if (
          spec.binding?.nodeId !== info.nodeId ||
          spec.binding.slotId !== info.slotId ||
          spec.binding.identity?.sha256 !== identity.sha256 ||
          spec.binding.ref !== ref.sha256 ||
          jobs.has(spec.id)
        )
          throw new Error('Слот или задание изменилось');
        const declined = reason(info, need);
        if (declined) return { declined };
      }
      const privateClient = clientOwner?.ref === ref.sha256;
      if (
        privateClient &&
        (retryOf ||
          declaration.steps.length !== 1 ||
          declaration.steps[0].backend !== 'minecraft-client' ||
          [...jobs.values()].some((j) => j.ref.sha256 === ref.sha256))
      )
        throw new Error('Нужен новый согласованный профиль одного клиента');
      const job = {
        ...(privateClient ? { privateClient: true } : {}),
        ...(pool ? { need, peer: spec.peer ?? null } : slot ? { binding: spec.binding } : {}),
        schemaVersion: 1,
        worker: identity,
        id: slot ? spec.id : `stand-${randomUUID()}`,
        number: ++lastNumber,
        name: declaration.id,
        ref,
        key: spec.key,
        requestHash,
        retryOf,
        note: String(spec.note ?? '').slice(0, 300),
        by: String(spec.by ?? '').slice(0, 60),
        steps: declaration.steps.map((s) => ({ id: s.id, kind: s.kind })),
        state: 'queued',
        createdAt: now(),
        seq: 0,
        events: [],
      };
      await fs.mkdir(dir(job.id));
      await persist(job);
      jobs.set(job.id, job);
      keys.set(job.key, job);
      kick();
      notify();
      return view(job);
    });
  const cancelJob = async (id) => {
    const job = get(id);
    if (TERMINAL.has(job.state)) return view(job);
    const patch = {
      cancelRequested: true,
      ...(job.state === 'queued'
        ? { state: 'cancelled', verdict: 'failed', error: 'Отменено до запуска', finishedAt: now() }
        : {}),
    };
    await persist({ ...job, ...patch });
    Object.assign(job, patch);
    if (active?.job.id === id) active.child.stdin.end();
    notify();
    return view(job);
  };
  const cancel = (id) =>
    serial(async () => {
      const result = await cancelJob(id);
      await settleLease();
      kick();
      return result;
    });
  async function setControl(next) {
    await saveJSON(controlFile, next);
    control = next;
    notify();
  }
  async function settleLease() {
    clearTimeout(leaseTimer);
    const lease = control.lease;
    if (!lease) return;
    const job = get(lease.job);
    if (!TERMINAL.has(job.state) && (lease.closing || Date.now() >= lease.until)) {
      if (!lease.closing)
        await setControl({ ...control, revision: control.revision + 1, lease: { ...lease, closing: true } });
      if (!job.cancelRequested) await cancelJob(job.id);
    }
    if (TERMINAL.has(job.state)) {
      await setControl({
        ...control,
        revision: control.revision + 1,
        lease: null,
        lastLease: { ...lease, releasedAt: Date.now(), state: job.state },
      });
    } else if (!control.lease.closing) {
      leaseTimer = setTimeout(
        () => {
          serial(settleLease)
            .then(kick)
            .catch(() => {
              process.stderr.write('Не удалось завершить окно приёмки, выдача заблокирована\n');
              active?.child.stdin.end();
            });
        },
        Math.max(1, lease.until - Date.now()),
      );
    }
  }
  const wait = async (job, query, reply) => {
    const since = Number(query.get('since') ?? 0),
      seconds = Number(query.get('timeout') ?? 600);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600)
      throw new Error('Некорректные параметры ожидания');
    const until = query.get('until');
    if (until && until.length > 300) throw new Error('until: не больше 300 символов');
    const regex = until ? new RegExp(until) : null;
    await new Promise((resolve) => {
      let timer,
        finished = false;
      const finish = async (reason) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        changes.off('change', check);
        reply.off('close', disconnect);
        response(reply, { ...(await view(job, since)), reason });
        resolve();
      };
      const check = () => {
        if (TERMINAL.has(job.state)) void finish('final');
        else if (stopping) void finish('shutdown');
        else if (regex && (job.events ?? []).some((e) => e.seq > since && regex.test(JSON.stringify(e))))
          void finish('until');
      };
      const disconnect = () => {
        finished = true;
        clearTimeout(timer);
        changes.off('change', check);
        resolve();
      };
      changes.on('change', check);
      reply.once('close', disconnect);
      timer = setTimeout(() => void finish('timeout'), seconds * 1000);
      check();
    });
  };
  const readLogFile = async (file, allowedRoot, tail) => {
    let rootReal, fileReal;
    try {
      rootReal = await fs.realpath(allowedRoot);
      fileReal = await fs.realpath(file);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const relative = path.relative(rootReal, fileReal);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error('Журнал вне задания');
    let handle;
    try {
      handle = await fs.open(fileReal, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('Журнал не является файлом');
      let confirmed;
      try {
        confirmed = await fs.realpath(file);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      const confirmedRelative = path.relative(rootReal, confirmed);
      if (
        !confirmedRelative ||
        confirmedRelative === '..' ||
        confirmedRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(confirmedRelative)
      )
        throw new Error('Журнал вне задания');
      const confirmedStat = await fs.lstat(confirmed);
      if (confirmedStat.dev !== stat.dev || confirmedStat.ino !== stat.ino)
        throw new Error('Журнал изменился во время чтения');
      const start = Math.max(0, stat.size - LOG_BYTES),
        length = stat.size - start;
      let text = '';
      if (length) {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        text = buffer.subarray(0, bytesRead).toString('utf8');
      }
      if (start) text = text.slice(text.indexOf('\n') + 1);
      const trimmed = text.trimEnd(),
        lines = trimmed ? trimmed.split('\n') : [];
      return {
        available: true,
        truncated: start > 0,
        lines: lines.slice(-tail).map((line) => line.slice(0, LOG_LINE_CHARS)),
      };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') throw new Error('Журнал не является файлом');
      throw error;
    } finally {
      await handle?.close();
    }
  };
  const liveLatest = async (job, step) => {
    // До execute в материализованных входах может лежать старый latest.log; он ещё не журнал текущего процесса.
    if (!job.runId || !(job.events ?? []).some((event) => event.stage === 'execute' && event.step === step))
      return null;
    const workRoot = path.join(dir(job.id), 'work');
    let entries;
    try {
      entries = await fs.readdir(workRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const workspaces = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(`${job.runId}-`));
    if (workspaces.length !== 1) return null;
    return {
      file: path.join(workRoot, workspaces[0].name, step, 'game', 'logs', 'latest.log'),
      root: workRoot,
    };
  };
  const log = async (job, query) => {
    const stream = query.get('stream') ?? 'events',
      step = query.get('step'),
      tail = Number(query.get('tail') ?? 80);
    if (
      !['stdout', 'stderr', 'events', 'latest'].includes(stream) ||
      !Number.isSafeInteger(tail) ||
      tail < 1 ||
      tail > LOG_TAIL_MAX
    )
      throw new Error('Некорректный источник или размер журнала');
    if (stream !== 'events' && !job.steps.some((s) => s.id === step)) throw new Error('Нужен step из задания');
    if (stream === 'latest') {
      const live = await liveLatest(job, step);
      if (live) {
        const answer = await readLogFile(live.file, live.root, tail);
        if (answer) return answer;
      }
    }
    if (!job.output) return { available: false, lines: [] };
    const file =
      stream === 'events'
        ? path.join(job.output, 'events.jsonl')
        : path.join(job.output, step, stream === 'latest' ? 'logs/latest.log' : `${stream}.log`);
    return (await readLogFile(file, dir(job.id), tail)) ?? { available: false, lines: [] };
  };
  let incoming = 0;
  const lookup = (key) => keys.get(key) ?? null;
  const history = createHistory({
    jobs,
    lookup,
    identity,
    worker,
    busy: () => incoming > 0 || stopping || lastNumber !== jobs.size,
  });
  async function receive(request, retryOf) {
    incoming++;
    try {
      return await submit(await bodyJSON(request), retryOf);
    } finally {
      incoming--;
    }
  }
  const server = http.createServer((request, reply) => {
    void (async () => {
      const url = new URL(request.url, 'http://worker');
      if (url.pathname === '/health' && request.method === 'GET')
        return response(reply, {
          protocolVersion: 1,
          dispatchVersion: 1,
          root,
          storeRoot: store.root,
          socket,
          identity,
          process: processIdentity(),
          ready,
          stopping,
          current: current(),
          ...(pool ? { pool: pool.snapshot() } : {}),
        });
      if (!ready) throw new Error('Worker ещё инициализируется');
      if (slot && url.pathname === '/slot' && request.method === 'GET') return response(reply, await slotInfo());
      if (pool && url.pathname === '/pool' && request.method === 'GET') return response(reply, pool.snapshot());
      if (pool && request.method === 'GET') {
        const proxy =
          /^\/(?:jobs\/(stand-[a-f0-9-]+)\/(log|artifacts|files)(\/.*)?|reports\/(stand-[a-f0-9-]+)(\/content)?)$/.exec(
            url.pathname,
          );
        if (proxy) {
          const job = get(proxy[1] ?? proxy[4]);
          if (!job.binding) throw new Error('Задание ещё не выдано');
          const bytes = Boolean(proxy[3] || proxy[5]);
          const result = await pool.read(job, url.pathname + url.search, bytes);
          return bytes ? raw(reply, result) : response(reply, result);
        }
      }
      if (url.pathname === '/retention' && request.method === 'POST') {
        if (pool) throw new Error('План хранения применяется на узле');
        const { days, before, confirm } = await bodyJSON(request);
        if (slot && days < (worker.slot.retentionDays ?? 30))
          throw new Error('Не истёк минимальный срок хранения узла');
        const plan = () => planRetention({ reports, jobs, days, before, confirm });
        if (!confirm) return response(reply, await plan());
        return response(
          reply,
          await serial(() => {
            if (control.lease || active || pool?.running().length || nextJob(jobs, control))
              throw new Error('Слот занят');
            return plan();
          }),
        );
      }
      if (request.method === 'POST' && url.pathname === '/history')
        return response(reply, await history.search(await bodyJSON(request)));
      if (request.method === 'POST' && url.pathname === '/history/page') {
        const { q, offset } = await bodyJSON(request);
        return response(reply, history.local(q, offset));
      }
      if (request.method === 'POST' && url.pathname === '/history/peer') {
        const { q, peer } = await bodyJSON(request);
        if (!peer || typeof peer !== 'string') throw new Error('Нет отправителя');
        return response(reply, await history.search(q, peer));
      }
      if (url.pathname === '/lookup' && request.method === 'POST') {
        const { key } = await bodyJSON(request);
        return response(reply, { job: lookup(key) });
      }
      if (url.pathname === '/control' && request.method === 'GET') return response(reply, control);
      if (url.pathname === '/control' && request.method === 'POST') {
        const command = await bodyJSON(request);
        const result = await serial(async () => {
          if ((pool || slot) && !['priority', 'pause', 'resume', 'pauseNode', 'resumeNode'].includes(command.action))
            throw new Error('Окна управления доступны только на выделенном исполнителе');
          if (
            ['pauseNode', 'resumeNode'].includes(command.action) &&
            (!pool ||
              !order.includes(command.nodeId) ||
              !worker.pool.nodes.some((n) => n.nodeId === command.nodeId && n.target))
          )
            throw new Error('Неизвестный узел');
          await setControl(changeControl(control, jobs, command));
          await settleLease();
          kick();
          return control;
        });
        return response(reply, result);
      }
      if (url.pathname === '/jobs' && request.method === 'GET') {
        const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
        const list = [...jobs.values()].filter((job) => (job.number ?? 0) < before);
        return response(reply, {
          jobs: list.slice(-100),
          current: current(),
          ...(pool ? { pool: pool.snapshot() } : {}),
          identity,
          nextBefore: list.length > 100 ? list.at(-100).number : null,
        });
      }
      if (url.pathname === '/jobs' && request.method === 'POST') return response(reply, await receive(request));
      // --- отчёты: единый каталог worker (SQLite + файлы), читается тем же control API
      if (url.pathname === '/reports' && request.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 200);
        return response(reply, { reports: reports.list({ limit: Number.isSafeInteger(limit) ? limit : 200 }) });
      }
      const reportMatch = /^\/reports\/(stand-[a-f0-9-]+)(?:\/(content))?$/.exec(url.pathname);
      if (reportMatch) {
        const report = reports.get(reportMatch[1]);
        if (!report) throw new Error(`Нет отчёта ${reportMatch[1]}`);
        if (!reportMatch[2]) return response(reply, { report });
        const file = reports.file(report.id, url.searchParams.get('file') ?? '');
        if (!file) throw new Error('Нет такого файла отчёта');
        const bytes = await fs.readFile(file.path);
        const type = file.path.endsWith('.png')
          ? 'image/png'
          : file.path.endsWith('.json')
            ? 'application/json; charset=utf-8'
            : file.path.endsWith('.log') || file.path.endsWith('.txt')
              ? 'text/plain; charset=utf-8'
              : 'application/octet-stream';
        return raw(reply, bytes, { type, name: file.path.split('/').pop() });
      }
      const artifact = /^\/jobs\/(stand-[a-f0-9-]+)\/artifacts(?:\/|$)/.exec(url.pathname);
      if (artifact)
        return await handleArtifacts({ job: get(artifact[1]), method: request.method, url, reply, store, root });
      const match = /^\/jobs\/(stand-[a-f0-9-]+)(?:\/(wait|cancel|retry|log))?$/.exec(url.pathname);
      if (!match) throw new Error('Неизвестный запрос worker');
      const job = get(match[1]),
        action = match[2];
      if (!action && request.method === 'GET') return response(reply, await view(job));
      if (action === 'wait' && request.method === 'GET') return wait(job, url.searchParams, reply);
      if (action === 'log' && request.method === 'GET') return response(reply, await log(job, url.searchParams));
      if (action === 'cancel' && request.method === 'POST') return response(reply, await cancel(job.id));
      if (action === 'retry' && request.method === 'POST') return response(reply, await receive(request, job.id));
      throw new Error('Неизвестная команда worker');
    })().catch((error) => response(reply, { error: error.message }, 400));
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;
  const startup = path.join(root, 'startup.lock');
  await fs.mkdir(startup);
  let ownsRoot = false;
  const ownerFile = path.join(root, 'owner.json');
  let listening = false,
    startupHeld = true;
  try {
    await saveJSON(path.join(startup, 'owner.json'), processIdentity());
    if ((await existing(ownerFile)) && processAlive(await readJSON(ownerFile)))
      throw new Error('Корень уже обслуживает живой worker');
    const role = worker.pool ? 'pool' : slot ? 'slot' : 'worker';
    const roleFile = path.join(root, 'role.json');
    if (await existing(roleFile)) {
      if ((await readJSON(roleFile)).role !== role) throw new Error('Для другой роли нужен отдельный корень очереди');
    } else {
      if (role !== 'worker' && ((await existing(path.join(root, 'owner.json'))) || (await fs.readdir(jobsRoot)).length))
        throw new Error('Для пула нужен отдельный корень очереди');
      await saveJSON(roleFile, { role });
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    listening = true;
    await fs.chmod(socket, 0o600);
    const loaded = [];
    for (const id of (await fs.readdir(jobsRoot)).filter((name) => QUEUE_ID.test(name)).sort()) {
      const job = await readJSON(path.join(dir(id), 'job.json'));
      if (job.id !== id || !job.key || !job.ref) throw new Error(`Повреждено задание ${id}`);
      // Каталог результатов задания известен и после перезапуска — из него берутся файлы отчёта.
      const resultsRoot = path.join(dir(id), 'results');
      if (await existing(resultsRoot))
        for (const name of await fs.readdir(resultsRoot)) {
          const passportFile = path.join(resultsRoot, name, 'passport.json');
          if (await existing(passportFile)) {
            recordOutput(job, (await readJSON(passportFile)).runId);
            const resultFile = path.join(job.output, 'result.json');
            if (await existing(resultFile)) {
              job.resultFile = resultFile;
              job.verdict = (await readJSON(resultFile)).verdict;
            }
          }
        }
      if (slot && !TERMINAL.has(job.state)) {
        const info = await readJSON(path.join(root, 'slot.json'));
        if (
          job.binding?.slotId !== info.slotId ||
          job.binding?.nodeId !== info.nodeId ||
          job.binding?.identity?.sha256 !== identity.sha256
        )
          throw new Error('Нельзя перенести выданное задание на другой слот');
      }
      if (pool && !TERMINAL.has(job.state) && job.worker?.sha256 !== identity.sha256)
        throw new Error('Обновление пула требует завершения очереди');
      if (Boolean(job.need) !== Boolean(pool) && !TERMINAL.has(job.state))
        throw new Error('Нельзя менять роль занятой очереди');
      if (
        pool &&
        job.state === 'running' &&
        (!job.binding || job.binding.ref !== job.ref.sha256 || job.binding.identity?.sha256 !== identity.sha256)
      )
        throw new Error('Нет подтверждения привязки к слоту');
      if (!pool && job.state === 'running') {
        const runnerFile = path.join(dir(id), 'runner.json');
        const owner = (await existing(runnerFile)) ? await readJSON(runnerFile) : null;
        // Без записи runner gate START ещё не мог быть отправлен: JVM не запускалась.
        if (owner && processAlive(owner))
          throw new Error(`Предыдущий исполнитель ${id} ещё работает; дождитесь его остановки`);
        // Потомки JVM отдельно записаны самим runner.
        const inspect = async (base) => {
          if (!(await existing(base))) return;
          for (const entry of await fs.readdir(base, { withFileTypes: true })) {
            const file = path.join(base, entry.name);
            if (entry.isDirectory()) await inspect(file);
            else if (entry.name === 'process.json' && processAlive(await readJSON(file)))
              throw new Error(`Процесс задания ${id} ещё работает`);
          }
        };
        await inspect(path.join(dir(id), 'results'));
        job.state = 'error';
        job.verdict = 'failed';
        job.error = 'Worker прервался; повтор использует те же входы';
        job.finishedAt = now();
        await fs.rm(path.join(dir(id), 'work'), { recursive: true, force: true });
        await persist(job);
      }
      loaded.push(job);
    }
    for (const job of loaded.sort(
      (a, b) => (a.number ?? 0) - (b.number ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    )) {
      if (
        keys.has(job.key) ||
        (pool && job.state === 'running' && pool.running().some((other) => other.binding.nodeId === job.binding.nodeId))
      )
        throw new Error('Найдены противоречивые привязки');
      jobs.set(job.id, job);
      keys.set(job.key, job);
      lastNumber = Math.max(lastNumber, job.number ?? 0);
    }
    if ((slot || pool) && control.lease) throw new Error('Сначала завершите действующее окно');
    if (slot) worker.slot.slotId = (await readJSON(path.join(root, 'slot.json'))).slotId;
    await saveJSON(path.join(root, 'worker.json'), worker);
    await saveJSON(ownerFile, processIdentity());
    ownsRoot = true;
    await settleLease();
    history.ready();
    ready = true;
    await fs.rm(startup, { recursive: true });
    startupHeld = false;
    // Отчёты заданий, завершённых до перезапуска worker, дособираются при старте.
    for (const job of loaded) {
      if (pool || !TERMINAL.has(job.state)) continue;
      await formReport(job).catch((error) => {
        process.stderr.write(`Отчёт ${job.id} не собран: ${error.message}\n`);
      });
    }
    kick();
    await new Promise((resolve) => {
      wakeStop = resolve;
      const stop = () => {
        stopping = true;
        active?.child.stdin.end();
        notify();
        resolve();
      };
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      server.once('close', resolve);
    });
    await pool?.close();
    if (pumping) await pumping;
    await serialWork;
  } finally {
    stopping = true;
    clearTimeout(admissionTimer);
    clearTimeout(leaseTimer);
    active?.child.stdin.end();
    notify();
    if (listening) {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    if (ownsRoot) await saveJSON(ownerFile, { ...processIdentity(), exited: true });
    if (startupHeld) await fs.rm(startup, { recursive: true, force: true });
  }
}

/** Явное удаление аварийного socket только после проверки старого владельца; живые задания проверит serve. */
export async function recoverSocket(root, socket = path.join(root, 'worker.sock')) {
  root = path.resolve(root);
  socket = path.resolve(socket);
  const lock = path.join(root, 'recovery.lock');
  await fs.mkdir(lock);
  await saveJSON(path.join(lock, 'owner.json'), processIdentity());
  const startup = path.join(root, 'startup.lock');
  let acquired = false,
    verifiedStartupOwner = false;
  try {
    if (await existing(startup)) {
      if (processAlive(await readJSON(path.join(startup, 'owner.json')))) throw new Error('Worker ещё запускается');
      verifiedStartupOwner = true;
      await fs.rm(startup, { recursive: true });
    }
    await fs.mkdir(startup);
    acquired = true;
    await saveJSON(path.join(startup, 'owner.json'), processIdentity());
    try {
      await workerRequest(socket, { timeoutSeconds: 0 });
      throw new Error('Socket обслуживает живой worker');
    } catch (error) {
      if (!['ECONNREFUSED', 'ENOENT'].includes(error.code)) throw error;
    }
    const ownerFile = path.join(root, 'owner.json');
    if (await existing(ownerFile)) {
      if (processAlive(await readJSON(ownerFile))) throw new Error('Предыдущий worker ещё жив');
    } else if (!verifiedStartupOwner) throw new Error('Нет подтверждённого владельца аварийного socket');
    const st = await existing(socket);
    if (st && !st.isSocket()) throw new Error('Вместо socket находится другой файл');
    if (st) await fs.unlink(socket);
    return { сообщение: 'Аварийный socket убран; запустите worker' };
  } finally {
    if (acquired) await fs.rm(startup, { recursive: true, force: true });
    await fs.rm(lock, { recursive: true });
  }
}
