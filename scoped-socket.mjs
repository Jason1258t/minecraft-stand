/** Один закрытый канал супервизора на время окна, без сетевого слушателя. */
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { workerRequest } from './queue-client.mjs';

export async function serveControl(root, controller, actor, token) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Нужен ключ оператора на это окно');
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error('Нужен закрытый каталог');
  const socket = path.join(root, 'control.sock');
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.method !== 'POST' || req.url !== '/v1/action') throw new Error();
      const chunks = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 2048) throw new Error();
        chunks.push(part);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      if (typeof body.token !== 'string' || !timingSafeEqual(Buffer.from(body.token), Buffer.from(token)))
        throw new Error();
      const result = await controller.request(actor, body.command);
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: 'Отказ или неизвестный исход. Сверьте номер действия.' }));
    }
  });
  server.requestTimeout = 5000;
  server.listen(socket);
  await once(server, 'listening');
  fs.chmodSync(socket, 0o600);
  return async () => {
    server.close();
    await controller.close();
  };
}

export async function requestControl(root, command, token) {
  const socket = path.join(root, 'control.sock');
  const dir = fs.lstatSync(root),
    file = fs.lstatSync(socket);
  if (!dir.isDirectory() || !file.isSocket() || [dir, file].some((s) => s.uid !== process.getuid() || s.mode & 0o077))
    throw new Error('unsupported: нет закрытого канала');
  return workerRequest(socket, { method: 'POST', path: '/v1/action', body: { command, token }, timeoutSeconds: 90 });
}
