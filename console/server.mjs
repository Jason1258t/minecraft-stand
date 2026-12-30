import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { gameWindow } from './window.mjs';
import { exportArchive } from './export.mjs';
import { operations, requireThat, sha } from './operations.mjs';
import { unknownHistory } from '../history.mjs';
import { digest } from '../passport.mjs';

const actions = {
  submit: ['ref'],
  cancel: ['id'],
  retry: ['id'],
  priority: ['id', 'priority', 'revision'],
  pause: ['revision'],
  resume: ['revision'],
  pauseNode: ['revision', 'nodeId'],
  resumeNode: ['revision', 'nodeId'],
  reserve: ['revision', 'id', 'client', 'minutes'],
  open: ['revision', 'lease'],
  checkpoint: ['revision', 'lease'],
  rejoin: ['revision', 'lease'],
  release: ['revision', 'lease'],
  retention: ['before', 'confirm'],
};
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
async function json(request) {
  requireThat(request.headers['content-type'] === 'application/json', 'Ожидается JSON', 415);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    requireThat(bytes <= 16384, 'Слишком большой запрос', 413);
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    requireThat(false);
  }
  requireThat(body && Object.getPrototypeOf(body) === Object.prototype);
  return body;
}

export async function startConsole(config) {
  const api = operations(config);
  requireThat(
    path.isAbsolute(config.listen) &&
      path.isAbsolute(config.socket) &&
      path.isAbsolute(config.state) &&
      Array.isArray(config.profiles) &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(config.origin),
    'Проверьте конфигурацию консоли',
  );
  await fs.mkdir(config.state, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(config.state, 'audit.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS audit (time INTEGER, request TEXT, actor TEXT, role TEXT, operation TEXT, subject TEXT, outcome TEXT);
    CREATE TABLE IF NOT EXISTS intents (key TEXT PRIMARY KEY, actor TEXT, hash TEXT, result TEXT, job TEXT);`);
  const audit = db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?,?)');
  const lookup = db.prepare('SELECT * FROM intents WHERE key=?');
  const owns = db.prepare('SELECT 1 FROM intents WHERE actor=? AND job=?');
  const access = config.profiles.some((profile) => profile.window?.port)
    ? gameWindow(config, api.call, (id, event) => {
        audit.run(Date.now(), randomUUID(), 'worker', 'system', 'окно', id, event);
      })
    : null;
  const sessions = new Map();
  const subscribers = new Set();
  let attempts = 0,
    minute = 0;
  const loadUsers = async () => JSON.parse(await fs.readFile(config.users, 'utf8'));
  const authenticate = async (token) => {
    const hash = sha(token);
    const session = sessions.get(hash);
    const users = await loadUsers();
    const actor = users.find(
      (user) => user.sha256 === (session?.user ?? hash) && (!user.until || user.until > Date.now()),
    );
    requireThat(
      actor &&
        ['viewer', 'operator', 'admin'].includes(actor.role) &&
        /^[A-Za-z0-9._-]{1,64}$/.test(actor.name) &&
        (!session || session.until > Date.now()),
      'Требуется действующий ключ доступа',
      401,
    );
    return actor;
  };

  async function command(actor, body, requestKey, checkOnly) {
    requireThat(actor.role !== 'viewer', 'Только просмотр', 403);
    requireThat(typeof requestKey === 'string' && /^[a-zA-Z0-9_-]{16,96}$/.test(requestKey), 'Нужен ключ операции');
    const { action } = body;
    requireThat(
      Object.hasOwn(actions, action) && Object.keys(body).every((k) => k === 'action' || actions[action].includes(k)),
    );
    requireThat(
      actions[action].every(
        (field) => Object.hasOwn(body, field) || (action === 'retention' && !body.confirm && !body.before),
      ),
    );
    const key = digest([config.socket, actor.name, requestKey]);
    const hash = digest(body);
    const previous = lookup.get(key);
    const launch = action === 'submit' || action === 'retry';
    if (previous) {
      requireThat(previous.hash === hash, 'Ключ связан с другими входами', 409);
      if (previous.result) return JSON.parse(previous.result);
      const job = launch ? await api.reconcile(key) : null;
      requireThat(job, 'Исход неизвестен. Сверьте состояние по квитанции.', 503);
      db.prepare('UPDATE intents SET result=?, job=? WHERE key=?').run(JSON.stringify(job), job.id, key);
      return job;
    }
    requireThat(!checkOnly, 'Ключ не зарегистрирован', 404);
    db.prepare('INSERT INTO intents(key,actor,hash) VALUES(?,?,?)').run(key, actor.name, hash);
    let result;
    try {
      result = await api.mutate(body, actor, key, (id) => Boolean(owns.get(actor.name, id)));
    } catch (error) {
      if (launch && !error.status) requireThat(false, 'Не удалось подтвердить отправку', 503);
      throw error;
    }
    db.prepare('UPDATE intents SET result=?, job=? WHERE key=?').run(
      JSON.stringify(result),
      launch ? result.id : null,
      key,
    );
    return result;
  }

  let refreshing = false;
  async function broadcast() {
    if (refreshing || !subscribers.size) return;
    refreshing = true;
    try {
      const data = await api.overview().catch(() => null);
      const message = `id: ${Date.now()}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const subscriber of subscribers) {
        const { reply, token } = subscriber;
        const actor = await authenticate(token).catch(() => null);
        if (!actor || actor.role !== subscriber.role || !reply.write(message)) {
          subscribers.delete(subscriber);
          reply.end();
        }
      }
    } finally {
      refreshing = false;
    }
  }

  const server = createServer(async (request, reply) => {
    const requestId = randomUUID();
    let actor,
      operation = 'доступ',
      subject = '';
    const record = (outcome) =>
      audit.run(Date.now(), requestId, actor?.name ?? '', actor?.role ?? '', operation, subject, outcome);
    const send = (status, value) => {
      reply.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      reply.end(JSON.stringify({ schemaVersion: 1, requestId, ...value }));
    };
    reply.setHeader('Cache-Control', 'no-store');
    reply.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    reply.setHeader('X-Content-Type-Options', 'nosniff');
    reply.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(request.url, config.origin);
      requireThat(
        request.headers.host === new URL(config.origin).host &&
          url.origin === config.origin &&
          (!request.headers.origin || request.headers.origin === config.origin) &&
          (!request.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(request.headers['sec-fetch-site'])),
        'Запрещённый источник',
        403,
      );
      const get = request.method === 'GET';
      if (get && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const bytes = await fs.readFile(new URL(file, import.meta.url));
        reply.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        reply.end(bytes);
        return;
      }
      requireThat(url.pathname.startsWith('/api/v1/'), 'Маршрут не найден', 404);
      const route = url.pathname.slice(8);
      const bearer = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
      const cookie = /(?:^|; )stand_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
      const token = bearer ?? cookie;
      if (!get)
        requireThat(
          request.method === 'POST' &&
            (bearer || (request.headers.origin === config.origin && request.headers['x-stand'] === '1')),
          'Запрещённый запрос',
          403,
        );
      if (route === 'login' && !get) {
        operation = 'вход';
        const now = Math.floor(Date.now() / 60000);
        if (now !== minute) {
          minute = now;
          attempts = 0;
        }
        requireThat(++attempts <= 60, 'Слишком много попыток', 429);
        const { key } = await json(request);
        requireThat(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key), 'Неверный ключ', 401);
        actor = await authenticate(key);
        requireThat(actor.sha256 === sha(key), 'Нужен личный ключ', 401);
        const session = randomBytes(32).toString('hex');
        sessions.set(sha(session), { user: actor.sha256, until: Date.now() + 3600000 });
        reply.setHeader(
          'Set-Cookie',
          `stand_session=${session}; HttpOnly; SameSite=Strict; Path=/api/v1/; Max-Age=3600; Secure`,
        );
        record('успех');
        return send(200, { ok: true });
      }
      requireThat(token, 'Требуется вход', 401);
      actor = await authenticate(token);
      const user = { name: actor.name, role: actor.role, download: actor.download === true };
      if (route === 'logout' && !get) {
        sessions.delete(sha(token));
        record('выход');
        return send(200, { ok: true });
      }
      if (!get && route === 'history') {
        const query = await json(request);
        if (query.consoleKey === true) {
          requireThat(typeof query.key === 'string' && /^[a-zA-Z0-9_-]{16,96}$/.test(query.key));
          query.key = digest([config.socket, actor.name, query.key]);
          query.sources = ['pool'];
          delete query.consoleKey;
        }
        const data = await api
          .call('/history', query)
          .catch(() => unknownHistory('Запрос отклонён или источник недоступен'));
        return send(200, { data: data?.historyVersion === 1 ? data : unknownHistory() });
      }
      if (get && route === 'overview')
        return send(200, { user, data: await api.overview(url.searchParams.get('before')) });
      if (get && route === 'events') {
        requireThat(subscribers.size < 32, 'Слишком много подключений', 429);
        reply.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
        reply.write('retry: 3000\n\n');
        const subscriber = { token, reply, role: actor.role };
        subscribers.add(subscriber);
        reply.once('close', () => subscribers.delete(subscriber));
        void broadcast();
        return;
      }
      if (get && route === 'window') {
        const { lease } = await api.call('/control');
        requireThat(lease && actor.role !== 'viewer' && actor.name === lease.actor, 'Нет допуска к окну', 403);
        record('просмотр окна');
        return send(200, { data: { socket: access?.path(lease.id) } });
      }
      if (get && route === 'audit') {
        requireThat(actor.role === 'admin', 'Нужна роль администратора', 403);
        return send(200, { data: db.prepare('SELECT * FROM audit ORDER BY rowid DESC LIMIT 100').all() });
      }
      if (get && route === 'validate') return send(200, { data: await api.validate(url.searchParams.get('ref')) });
      if (!get && ['actions', 'reconcile'].includes(route)) {
        const body = await json(request);
        requireThat(typeof body.action === 'string' && Object.hasOwn(actions, body.action));
        operation = body.action;
        subject = JSON.stringify({
          hash: digest(body),
          nodeId: ['home-server', 'windows', 'mac'].includes(body.nodeId) ? body.nodeId : undefined,
          ...Object.fromEntries(
            ['id', 'ref', 'revision', 'priority', 'lease', 'minutes', 'confirm']
              .filter(
                (k) =>
                  Number.isSafeInteger(body[k]) ||
                  (typeof body[k] === 'string' && /^[a-f0-9-]{32,64}$|^stand-[a-f0-9-]{36}$/.test(body[k])),
              )
              .map((k) => [k, body[k]]),
          ),
        });
        const key = request.headers['idempotency-key'];
        record('запрошено');
        const data = await command(actor, body, key, route === 'reconcile');
        if (access) await access.sync();
        record('принято ' + (data.id ?? data.revision ?? data.bytes ?? ''));
        void broadcast();
        return send(200, { data });
      }
      const archive = /^jobs\/(stand-[a-f0-9-]+)\/archive(?:\/([a-f0-9]{64}))?$/.exec(route);
      if (archive && get) {
        operation = archive[2] ? 'выгрузка мира' : 'выгрузка отчёта';
        subject = route;
        requireThat(user.download && actor.role === 'admin', 'Нет права на полный экспорт', 403);
        record('запрошено');
        const spec = await api.archive(archive[1], archive[2]);
        const sent = await exportArchive(reply, spec);
        record('отправлено ' + sent + ' Б');
        return;
      }
      const match = /^jobs\/(stand-[a-f0-9-]+)(?:\/(log|files)(?:\/([a-f0-9]{64}))?)?$/.exec(route);
      requireThat(match && get, 'Маршрут не найден', 404);
      const [, id, kind, opaque] = match;
      if (!kind) return send(200, { data: await api.detail(id) });
      if (kind === 'log' && !opaque) return send(200, { data: await api.log(id, url.searchParams) });
      operation = 'скачивание';
      subject = id + '/' + opaque;
      requireThat(kind === 'files' && opaque && user.download, 'Нет права на скачивание', 403);
      record('запрошено');
      const file = await api.file(id, opaque);
      record('выдано ' + file.data.length + ' Б ' + file.checksum);
      reply.writeHead(200, {
        'Content-Type': file.type,
        'Content-Length': file.data.length,
        'X-Checksum-SHA256': file.checksum,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
      reply.end(file.data);
    } catch (error) {
      const status = error.status ?? (error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 503 : 409);
      try {
        record('отказ ' + status);
      } catch {
        reply.destroy();
        return;
      }
      if (reply.headersSent) return reply.destroy();
      send(status, {
        error: error.status
          ? error.message
          : status === 503
            ? 'Нет связи с исполнителем'
            : 'Операция не подтверждена. Обновите состояние.',
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 80;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen, resolve);
  });
  await fs.chmod(config.listen, 0o600);
  const timer = setInterval(() => {
    for (const [key, value] of sessions) if (value.until <= Date.now()) sessions.delete(key);
    void broadcast();
  }, 3000);
  return async () => {
    clearInterval(timer);
    access?.stop();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    db.close();
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
  const stop = await startConsole(config);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
