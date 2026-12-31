/**
 * Мост отправителя: ограниченный доступ к worker для другого пользователя.
 *
 * Worker живёт в каталогах владельца очереди: его socket закрыт правами 0600, CAS и результаты ему не читать.
 * Мост — отдельная служба владельца очереди: свой Unix socket, путь по токену, а перевод запросов в control API
 * worker. Отправитель не получает прав на каталоги worker: байты входов он отдаёт мосту, мост сверяет SHA256 и сам
 * кладёт их в CAS; результаты мост отдаёт по списку файлов задания.
 *
 * Мост хранит только свои данные: владение заданиями (owners/) и временную загрузку (spool/). Очередь, runner и
 * конфигурация worker не меняются. Задание, созданное одним отправителем, другому недоступно.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ArtifactStore } from './store.mjs';
import { jobClosure } from './bundle.mjs';
import { checkJob } from './job.mjs';
import { relativeFile } from './files.mjs';
import { workerRequest, workerRequestBytes } from './queue-client.mjs';

export const BRIDGE_PROTOCOL = 1;
const SHA = /^[a-f0-9]{64}$/;
const PEER_ID = /^[\w.-]{1,64}$/;
const TERMINAL = new Set(['done', 'error', 'cancelled']);
const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;
const MAX_FILE_BYTES = 512 * 1024 ** 2;
const MAX_FILES = 20000;
const DEFAULT_MAX_OPEN_JOBS = 20;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const fail = (status, message) => {
  throw new HttpError(status, message);
};

/** Токен сравнивается по хешу и без времени: подбор по ответу невозможен. */
function peerByToken(peers, token) {
  if (typeof token !== 'string' || !token) return null;
  const given = createHash('sha256').update(token).digest();
  for (const [id, peer] of Object.entries(peers)) {
    const expected = createHash('sha256').update(peer.token).digest();
    if (expected.length === given.length && timingSafeEqual(expected, given)) return id;
  }
  return null;
}

/** Публичная часть задания: пути worker отправителю не нужны и лишний раз раскрывать их не стоит. */
const publicJob = (job) => {
  const { output, resultFile, ...rest } = job ?? {};
  return rest;
};

const sha256File = async (file) => {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }))
    hash.update(chunk);
  return hash.digest('hex');
};

/** Тело запроса дочитывается: иначе отправитель получит обрыв на середине загрузки. */
const drain = (request) =>
  new Promise((resolve) => {
    if (request.readableEnded || request.destroyed) {
      resolve();
      return;
    }
    request.resume();
    request.once('end', resolve);
    request.once('close', resolve);
    request.once('error', resolve);
  });

/**
 * Служба моста.
 *
 * root — каталог моста (владение и spool отдельно от очереди worker);
 * socket — свой Unix socket для отправителей;
 * workerSocket — control API worker;
 * peers — { имя: { token } }: у каждого отправителя свой токен.
 */
export async function serveBridge({
  root,
  socket,
  workerSocket,
  peers,
  mode = 0o660,
  maxUploadBytes = MAX_UPLOAD_BYTES,
  maxOpenJobs = DEFAULT_MAX_OPEN_JOBS,
  signal,
}) {
  root = path.resolve(root);
  socket = path.resolve(socket);
  workerSocket = path.resolve(workerSocket);
  if (Buffer.byteLength(socket) > 100) throw new Error('Путь Unix socket должен быть короче 101 байта');
  const list = Object.entries(peers ?? {});
  if (!list.length) throw new Error('Нужен хотя бы один отправитель с токеном');
  if (list.some(([, p]) => p?.slot) && list.length !== 1)
    throw new Error('Для слота нужен отдельный мост с одним диспетчером');
  for (const [id, peer] of list) {
    if (!PEER_ID.test(id)) throw new Error(`Недопустимое имя отправителя: ${id}`);
    if (typeof peer?.token !== 'string' || peer.token.length < 16)
      throw new Error(`Для отправителя ${id} нужен токен длиной не меньше 16 символов`);
    // Токен идёт в заголовке запроса: только печатные ASCII-символы без пробелов.
    if (!/^[\x21-\x7e]+$/.test(peer.token)) throw new Error(`Токен отправителя ${id} — только ASCII без пробелов`);
  }
  await fsp.mkdir(path.join(root, 'owners'), { recursive: true, mode: 0o700 });
  await fsp.mkdir(path.join(root, 'spool'), { recursive: true, mode: 0o700 });

  const ownersDir = path.join(root, 'owners');
  const ownerFile = (peer) => path.join(ownersDir, `${peer}.json`);
  const readOwner = async (peer) => {
    try {
      const data = JSON.parse(await fsp.readFile(ownerFile(peer), 'utf8'));
      if (data?.peer !== peer || !data.jobs || typeof data.jobs !== 'object') return { peer, jobs: {} };
      return { peer, jobs: data.jobs };
    } catch (error) {
      if (error.code === 'ENOENT') return { peer, jobs: {} };
      throw error;
    }
  };
  const writeOwner = async (data) => {
    const file = ownerFile(data.peer);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, file);
  };
  /** Владение заданием: чужое задание отправителю не показывается и не отменяется. */
  const ownJob = async (peer, id) => {
    const owner = await readOwner(peer);
    let entry = owner.jobs[id];
    // После сбоя между commit worker и owners восстанавливаем только единственного владельца выделенного слота.
    if (!entry && peers[peer].slot === true) {
      const { job } = await workerCall({ path: '/jobs/' + id });
      const info = await workerCall({ path: '/slot' });
      if (job?.binding?.slotId === info.slotId && job.id === id && job.key === id)
        entry = await remember(peer, id, { state: job.state, ref: job.ref.sha256, key: id });
    }
    if (!entry && (await workerHealth()).pool) {
      const { job } = await workerCall({ path: '/jobs/' + id }).catch(() => ({}));
      if (job?.peer === peer && job.id === id)
        entry = await remember(peer, id, { state: job.state, ref: job.ref.sha256, key: job.key });
    }
    if (!entry) fail(404, 'Задание не найдено или принадлежит другому отправителю');
    return { owner, entry };
  };
  let ownerWrites = Promise.resolve();
  const remember = (peer, id, info) => {
    const task = ownerWrites.then(() => saveOwner(peer, id, info));
    ownerWrites = task.catch(() => {});
    return task;
  };
  const saveOwner = async (peer, id, info) => {
    const owner = await readOwner(peer);
    owner.jobs[id] = { ...(owner.jobs[id] ?? {}), ...info, updatedAt: Date.now() };
    await writeOwner(owner);
    return owner.jobs[id];
  };

  /** Запрос к worker: недоступный socket пересоздаётся службой, мост это переживает без своего перезапуска. */
  const workerCall = async (request) => {
    try {
      return await workerRequest(workerSocket, { ...request, signal });
    } catch (error) {
      if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code))
        fail(503, 'Worker недоступен: socket пересоздан или служба остановлена');
      throw error;
    }
  };
  const workerHealth = async () => {
    const health = await workerCall({ path: '/health' });
    if (!health.ready) fail(409, 'Worker ещё не готов');
    return health;
  };
  // Каталог CAS worker не меняется при перезапуске службы: короткий кеш экономит обращения к worker.
  let cachedStore = null;
  const storeRoot = async () => {
    if (cachedStore && Date.now() - cachedStore.at < 5000) return cachedStore.root;
    const health = await workerHealth();
    cachedStore = { root: health.storeRoot, at: Date.now() };
    return cachedStore.root;
  };

  const spoolDir = (peer) => path.join(root, 'spool', peer);
  /** Байты входа: мост сверяет SHA256 и сам кладёт их в CAS worker — отправитель к CAS не имеет доступа. */
  const uploadBlob = async (peer, sha256, request) => {
    const store = new ArtifactStore(await storeRoot());
    const target = store.file({ sha256 });
    const existing = await fsp.lstat(target).catch(() => null);
    const declared = Number(request.headers['x-content-size'] ?? 0);
    if (existing?.isFile() && (!declared || existing.size === declared)) {
      await drain(request);
      return { sha256, size: existing.size, stored: false };
    }
    await fsp.mkdir(spoolDir(peer), { recursive: true, mode: 0o700 });
    const tmp = path.join(spoolDir(peer), `.put-${randomUUID()}`);
    const hash = createHash('sha256');
    let size = 0;
    let failure = null;
    try {
      const handle = await fsp.open(tmp, 'wx', 0o600);
      try {
        // Тело читается без pipeline: при отказе соединение остаётся целым, чтобы отправитель прочитал причину.
        for await (const chunk of request) {
          size += chunk.length;
          if (size > maxUploadBytes) {
            failure = new HttpError(413, 'Файл входа больше предельного размера');
            break;
          }
          hash.update(chunk);
          await handle.write(chunk);
        }
        if (!failure) await handle.sync();
      } finally {
        await handle.close();
      }
      if (failure) {
        await drain(request);
        throw failure;
      }
      const digest = hash.digest('hex');
      if (digest !== sha256) {
        await drain(request);
        fail(400, `SHA256 не совпал: ожидался ${sha256}, получен ${digest}`);
      }
      if (declared && declared !== size) fail(400, 'Размер входа не совпал с объявленным');
      await placeBlob(target, tmp);
      return { sha256, size, stored: true };
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  };
  /** Файл кладётся в CAS под своим именем-SHA256; чужой каталог и гонка не мешают. */
  const placeBlob = async (target, tmp) => {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      await fsp.rename(tmp, target);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      const copy = `${target}.bridge-${randomUUID()}`;
      try {
        await fsp.copyFile(tmp, copy);
        await fsp.rename(copy, target);
      } finally {
        await fsp.rm(copy, { force: true });
      }
      await fsp.rm(tmp, { force: true });
    }
  };

  const blobState = async (sha256) => {
    const store = new ArtifactStore(await storeRoot());
    const st = await fsp.lstat(store.file({ sha256 })).catch(() => null);
    return { present: Boolean(st?.isFile()), size: st?.isFile() ? st.size : 0 };
  };

  const submit = async (peer, body) => {
    const key = String(body?.key ?? '').trim();
    if (!key || key.length > 200) fail(400, 'Нужен ключ запроса длиной 1…200 символов');
    const ref = body?.ref;
    if (!SHA.test(ref?.sha256 ?? '')) fail(400, 'Нужен SHA256 задания');
    const health = await workerHealth();
    const store = new ArtifactStore(health.storeRoot);
    const declaration = checkJob(await store.json(ref));
    if (declaration.runner.sha256 !== health.identity.sha256 || declaration.runner.version !== health.identity.version)
      fail(409, 'Нужна другая установленная версия runner');
    // Полноту входов проверяет мост: в CAS worker должны лежать все байты задания.
    await jobClosure(declaration, store, { remoteWorld: !!health.pool });
    const owner = await readOwner(peer);
    const open = Object.values(owner.jobs).filter((entry) => !TERMINAL.has(entry.state)).length;
    if (open >= maxOpenJobs && !Object.values(owner.jobs).some((entry) => entry.key === key))
      fail(429, `У отправителя ${peer} уже ${open} незавершённых заданий`);
    const result = await workerCall({
      method: 'POST',
      path: '/jobs',
      body: {
        ref,
        key,
        note: body?.note ?? '',
        by: body?.by ?? '',
        ...(health.pool ? { peer } : {}),
        ...(peers[peer].slot === true ? { id: body.id, binding: body.binding } : {}),
      },
    });
    if (result.declined) return result;
    await remember(peer, result.job.id, {
      createdAt: Date.now(),
      ref: ref.sha256,
      key,
      state: result.job.state,
      name: result.job.name,
    });
    return { job: publicJob(result.job), position: result.position, seq: result.seq ?? 0, events: result.events ?? [] };
  };

  const retry = async (peer, id, body) => {
    await ownJob(peer, id);
    const key = String(body?.key ?? '').trim();
    if (!key || key.length > 200) fail(400, 'Нужен ключ запроса длиной 1…200 символов');
    const result = await workerCall({
      method: 'POST',
      path: `/jobs/${id}/retry`,
      body: { key, peer, note: body?.note ?? '', by: body?.by ?? '' },
    });
    await remember(peer, result.job.id, {
      createdAt: Date.now(),
      ref: result.job.ref?.sha256,
      key,
      state: result.job.state,
      retryOf: id,
    });
    return { job: publicJob(result.job), position: result.position, seq: result.seq ?? 0, events: result.events ?? [] };
  };

  const jobView = async (peer, id) => {
    const { entry } = await ownJob(peer, id);
    const view = await workerCall({ path: `/jobs/${id}` });
    await remember(peer, id, { state: view.job?.state });
    return { ...view, job: publicJob(view.job), owned: entry.createdAt ?? null };
  };

  const jobWait = async (peer, id, query) => {
    await ownJob(peer, id);
    const timeout = Number(query.get('timeout') ?? 600);
    const since = Number(query.get('since') ?? 0);
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 3600) fail(400, 'Некорректное время ожидания');
    const params = new URLSearchParams({ timeout: String(timeout), since: String(since) });
    const until = query.get('until');
    if (until) params.set('until', until);
    const result = await workerCall({
      path: `/jobs/${id}/wait?${params}`,
      timeoutSeconds: Math.min(3600, Math.ceil(timeout)) + 30,
    });
    await remember(peer, id, { state: result.job?.state });
    return { ...result, job: publicJob(result.job) };
  };

  const jobLog = async (peer, id, query) => {
    await ownJob(peer, id);
    const params = new URLSearchParams();
    for (const name of ['stream', 'step', 'tail']) {
      const value = query.get(name);
      if (value !== null) params.set(name, value);
    }
    const suffix = params.toString() ? `?${params}` : '';
    return workerCall({ path: `/jobs/${id}/log${suffix}` });
  };

  const jobCancel = async (peer, id) => {
    await ownJob(peer, id);
    const result = await workerCall({ method: 'POST', path: `/jobs/${id}/cancel` });
    await remember(peer, id, { state: result.job?.state });
    return { ...result, job: publicJob(result.job) };
  };

  /** Каталог результатов задания: только внутри очереди worker и только самого задания. */
  const jobOutput = async (id) => {
    const health = await workerHealth();
    const view = await workerCall({ path: `/jobs/${id}` });
    const output = view.job?.output;
    if (typeof output !== 'string' || !output) return null;
    const relative = path.relative(health.root, output);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      fail(403, 'Каталог результатов вне очереди worker');
    if (!relative.startsWith(`jobs${path.sep}${id}${path.sep}`)) fail(403, 'Каталог результатов вне задания');
    return output;
  };

  const listFiles = async (output, { includeWorld = false } = {}) => {
    const files = [];
    const walk = async (directory, prefix) => {
      for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          // Мир — тяжёлое дерево: по умолчанию мост его не отдаёт.
          if (!includeWorld && entry.name === 'world') continue;
          await walk(path.join(directory, entry.name), rel);
        } else if (entry.isFile()) {
          if (files.length >= MAX_FILES) break;
          const full = path.join(directory, entry.name);
          const st = await fsp.lstat(full);
          if (st.size > MAX_FILE_BYTES) continue;
          files.push({ name: rel, size: st.size, sha256: await sha256File(full) });
        }
      }
    };
    await walk(output, '');
    return files;
  };

  const openFile = async (output, name) => {
    relativeFile(name);
    const root = await fsp.realpath(output);
    const full = path.join(root, name);
    const real = await fsp.realpath(full).catch(() => null);
    if (!real) fail(404, 'Нет такого файла результата');
    const relative = path.relative(root, real);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) fail(403, 'Файл вне каталога результатов');
    const st = await fsp.lstat(real);
    if (!st.isFile()) fail(404, 'Нет такого файла результата');
    if (st.size > MAX_FILE_BYTES) fail(413, 'Файл результата больше предельного размера');
    return { file: real, size: st.size };
  };

  const visiblePool = (pool, owner) => ({
    ...pool,
    nodes: pool.nodes.map(({ slotId, current, ...n }) => ({ ...n, current: owner.jobs[current] ? current : null })),
  });
  const jobs = async (peer) => {
    const owner = await readOwner(peer);
    const health = await workerCall({ path: '/health' }).catch(() => null);
    const list = [];
    for (const [id, entry] of Object.entries(owner.jobs)) {
      const view = await workerCall({ path: `/jobs/${id}` }).catch(() => null);
      list.push(
        view
          ? { ...publicJob(view.job), ownedSince: entry.createdAt ?? null }
          : { id, state: entry.state ?? 'unknown', name: entry.name ?? null, note: entry.note ?? '', missing: true },
      );
    }
    const current = list.find((job) => job.state === 'running')?.id ?? null;
    return {
      jobs: list,
      current,
      busy: Boolean(health?.current),
      ...(health?.pool ? { pool: visiblePool(health.pool, owner) } : {}),
      identity: health?.identity ?? null,
      peer,
    };
  };

  const respond = (reply, value, status = 200) => {
    if (reply.destroyed || reply.writableEnded) return;
    reply.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    reply.end(JSON.stringify(value));
  };

  const server = http.createServer((request, reply) => {
    void (async () => {
      const url = new URL(request.url, 'http://bridge');
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const peer = peerByToken(peers, token);
      if (!peer) fail(401, 'Нужен токен отправителя');
      if (url.pathname === '/bridge/health' && request.method === 'GET') {
        const health = await workerCall({ path: '/health' }).catch((error) => ({ error: error.message }));
        return respond(reply, {
          protocolVersion: BRIDGE_PROTOCOL,
          peer,
          ready: Boolean(health.ready),
          stopping: Boolean(health.stopping),
          identity: health.identity ?? null,
          busy: Boolean(health.current),
          error: health.error ?? null,
        });
      }
      if (url.pathname === '/bridge/pool' && request.method === 'GET')
        return respond(reply, visiblePool(await workerCall({ path: '/pool' }), await readOwner(peer)));
      if (url.pathname === '/bridge/pool' && request.method === 'POST' && peers[peer].poolAdmin === true) {
        const { action, nodeId, revision } = await readJSON(request);
        if (!['pauseNode', 'resumeNode'].includes(action)) fail(403, 'Недоступное действие');
        const result = await workerCall({
          method: 'POST',
          path: '/control',
          body: { action, nodeId, revision, actor: peer },
        });
        return respond(reply, { revision: result.revision });
      }
      if (peers[peer].slot === true && request.method === 'GET') {
        if (url.pathname === '/bridge/slot') return respond(reply, await workerCall({ path: '/slot' }));
        const report =
          /^\/bridge\/(?:reports\/(stand-[a-f0-9-]+)(\/content)?|jobs\/(stand-[a-f0-9-]+)\/artifacts(\/[a-f0-9]{64})?)$/.exec(
            url.pathname,
          );
        if (report) {
          await ownJob(peer, report[1] ?? report[3]);
          const path = url.pathname.slice(7) + url.search;
          if (!report[2] && !report[4]) return respond(reply, await workerCall({ path }));
          return reply.end(await workerRequestBytes(workerSocket, { path, signal }));
        }
      }
      const blob = /^\/bridge\/blobs\/([a-f0-9]{64})$/.exec(url.pathname);
      if (blob) {
        if (request.method === 'GET') return respond(reply, await blobState(blob[1]));
        if (request.method === 'PUT') return respond(reply, await uploadBlob(peer, blob[1], request));
        fail(405, 'Неизвестная команда моста');
      }
      if (url.pathname === '/bridge/history' && request.method === 'POST') {
        const q = await readJSON(request);
        return respond(reply, await workerCall({ method: 'POST', path: '/history/peer', body: { peer, q } }));
      }
      if (url.pathname === '/bridge/jobs' && request.method === 'GET') return respond(reply, await jobs(peer));
      if (url.pathname === '/bridge/jobs' && request.method === 'POST') {
        const body = await readJSON(request);
        return respond(reply, await submit(peer, body));
      }
      const route = /^\/bridge\/jobs\/(stand-[a-f0-9-]+)(?:\/(wait|cancel|retry|log|files)(?:\/(.*))?)?$/.exec(
        url.pathname,
      );
      if (!route) fail(404, 'Неизвестный запрос моста');
      const [, id, action, tail] = route;
      if (!action && request.method === 'GET') return respond(reply, await jobView(peer, id));
      if (action === 'wait' && request.method === 'GET')
        return respond(reply, await jobWait(peer, id, url.searchParams));
      if (action === 'log' && request.method === 'GET') return respond(reply, await jobLog(peer, id, url.searchParams));
      if (action === 'cancel' && request.method === 'POST') return respond(reply, await jobCancel(peer, id));
      if (action === 'retry' && request.method === 'POST')
        return respond(reply, await retry(peer, id, await readJSON(request)));
      if (action === 'files' && request.method === 'GET') {
        await ownJob(peer, id);
        const { job } = await workerCall({ path: '/jobs/' + id });
        if (job.binding && !job.output && (await workerHealth()).pool) {
          const path = url.pathname.slice(7) + url.search;
          if (!tail) return respond(reply, await workerCall({ path }));
          return reply.end(await workerRequestBytes(workerSocket, { path, signal }));
        }
      }
      if (action === 'files' && request.method === 'GET' && !tail) {
        await ownJob(peer, id);
        const output = await jobOutput(id);
        if (!output) return respond(reply, { files: [] });
        const includeWorld = url.searchParams.get('includeWorld') === 'true';
        return respond(reply, { files: await listFiles(output, { includeWorld }) });
      }
      if (action === 'files' && request.method === 'GET' && tail) {
        await ownJob(peer, id);
        const output = await jobOutput(id);
        if (!output) fail(404, 'У задания нет результатов');
        const { file, size } = await openFile(output, decodeURIComponent(tail));
        reply.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': size,
          'X-Content-Type-Options': 'nosniff',
        });
        await pipeline(fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }), reply);
        return undefined;
      }
      fail(405, 'Неизвестная команда моста');
    })().catch((error) => {
      const status = error.status ?? (error.code === 'ENOENT' ? 404 : 400);
      respond(reply, { error: error.message }, status);
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 1000;

  await fsp.rm(socket, { force: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  await fsp.chmod(socket, mode);
  const stop = () => {
    try {
      server.close();
      server.closeAllConnections();
    } catch {
      /* Сервер ещё не слушает. */
    }
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await new Promise((resolve) => {
      const done = () => resolve();
      server.once('close', done);
      signal?.addEventListener('abort', done, { once: true });
    });
  } finally {
    stop();
    await fsp.rm(socket, { force: true });
  }
}

async function readJSON(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) fail(413, 'Запрос моста слишком большой');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'Запрос моста — не JSON');
  }
}
