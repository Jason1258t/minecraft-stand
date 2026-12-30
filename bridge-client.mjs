/** Клиент моста отправителя: те же операции control API, но через токен и свой socket. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Токен отправителя: в конфигурации прямо или отдельным файлом (0600). */
export async function bridgeToken(target) {
  const read = async (value) => {
    if (!/^[\x21-\x7e]+$/.test(value)) throw new Error('Токен моста — только печатные ASCII-символы без пробелов');
    return value;
  };
  if (typeof target?.token === 'string' && target.token) return read(target.token);
  if (typeof target?.tokenFile === 'string' && target.tokenFile) {
    const token = (await fsp.readFile(target.tokenFile, 'utf8')).trim();
    if (!token) throw new Error('Файл токена моста пуст');
    return read(token);
  }
  throw new Error('Нужен токен моста: token или tokenFile');
}

/** Путь control API worker → путь моста: у моста свои префикс и правила владения. */
export function bridgePath(target) {
  const value = String(target ?? '');
  if (value === '/health') return '/bridge/health';
  if (value === '/jobs' || value.startsWith('/jobs/')) return `/bridge${value}`;
  throw new Error(`Мост не обслуживает запрос ${value}`);
}

const authorize = (token) => ({ Authorization: `Bearer ${token}` });

export function bridgeRequest(
  socketPath,
  { method = 'GET', path = '/bridge/health', body = null, token, timeoutSeconds = 30, signal } = {},
) {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 3700)
    throw new Error('Некорректный timeout запроса моста');
  return new Promise((resolve, reject) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const request = http.request(
      {
        signal,
        agent: false,
        socketPath,
        path,
        method,
        headers: {
          ...authorize(token),
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        },
      },
      (response) => {
        response.setEncoding('utf8');
        let received = '',
          bytes = 0;
        response.on('data', (chunk) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > 16 * 1024 * 1024) {
            request.destroy(new Error('Ответ моста слишком большой'));
            return;
          }
          received += chunk.toString('utf8');
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const result = JSON.parse(received);
            if (response.statusCode !== 200) reject(new Error(result.error ?? `Мост: HTTP ${response.statusCode}`));
            else resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    const timer = setTimeout(
      () => request.destroy(new Error('Истекло время ожидания ответа моста')),
      (timeoutSeconds + 10) * 1000,
    );
    request.on('close', () => clearTimeout(timer));
    request.end(data);
  });
}

/** Байты файла результата: ответ не разбирается как JSON. */
export function bridgeRequestBytes(socketPath, { path, token, timeoutSeconds = 120, signal } = {}) {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 3700)
    throw new Error('Некорректный timeout запроса моста');
  return new Promise((resolve, reject) => {
    const request = http.request(
      { signal, agent: false, socketPath, path, method: 'GET', headers: authorize(token) },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 512 * 1024 ** 2) {
            request.destroy(new Error('Файл моста слишком большой'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200) {
            const text = Buffer.concat(chunks).toString('utf8');
            let message = `Мост: HTTP ${response.statusCode}`;
            try {
              message = JSON.parse(text).error ?? message;
            } catch {
              /* Ответ не JSON. */
            }
            reject(new Error(message));
          } else resolve(Buffer.concat(chunks));
        });
      },
    );
    request.on('error', reject);
    const timer = setTimeout(
      () => request.destroy(new Error('Истекло время ожидания ответа моста')),
      (timeoutSeconds + 10) * 1000,
    );
    request.on('close', () => clearTimeout(timer));
    request.end();
  });
}

/** Загрузка байтов входа: мост сверяет SHA256 и сам кладёт их в CAS worker. */
export function bridgeUpload(socketPath, file, { sha256, size, token, timeoutSeconds = 3600, signal } = {}) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('Нужен размер входа');
  return new Promise((resolve, reject) => {
    const stream =
      typeof file === 'string'
        ? fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })
        : file;
    const request = http.request(
      {
        signal,
        agent: false,
        socketPath,
        path: `/bridge/blobs/${sha256}`,
        method: 'PUT',
        headers: {
          ...authorize(token),
          'Content-Type': 'application/octet-stream',
          'Content-Length': size,
          'X-Content-Size': String(size),
        },
      },
      (response) => {
        response.setEncoding('utf8');
        let received = '';
        response.on('data', (chunk) => {
          received += chunk.toString('utf8');
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const result = JSON.parse(received);
            if (response.statusCode !== 200) reject(new Error(result.error ?? `Мост: HTTP ${response.statusCode}`));
            else resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', (error) => {
      stream.destroy();
      reject(error);
    });
    const timer = setTimeout(
      () => request.destroy(new Error('Истекло время ожидания ответа моста')),
      (timeoutSeconds + 10) * 1000,
    );
    request.on('close', () => clearTimeout(timer));
    stream.on('error', (error) => request.destroy(error));
    stream.pipe(request);
  });
}

/** Проверка целостности скачанного файла: хеш моста и хеш байтов должны совпасть. */
export function digestBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Имя файла результата в URL: сегменты пути кодируются отдельно. */
export function filePath(name) {
  return name
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/** Каталог локального результата: тот же порядок, что и у прямого transport. */
export function resultPath(destination, name) {
  const target = path.join(destination, name);
  const relative = path.relative(destination, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Файл вне каталога результата');
  return target;
}

/** Диагностика отправителя: состояние моста, worker и собственные задания. */
export async function bridgeCheck(target) {
  const token = await bridgeToken(target);
  const health = await bridgeRequest(target.socket, { path: '/bridge/health', token });
  const jobs = await bridgeRequest(target.socket, { path: '/bridge/jobs', token });
  return { ...health, задания: jobs.jobs ?? [], занято: Boolean(jobs.busy) };
}
