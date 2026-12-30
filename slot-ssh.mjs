/** Запросы к одному выделенному мосту через установленную программу SSH без проброса портов. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { bridgeRequest, bridgeRequestBytes, bridgeToken, bridgeUpload } from './bridge-client.mjs';

export async function slotSSH(target, request, signal, file) {
  const { host, node, entry } = target.ssh;
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host) ||
    ![node, entry, target.socket].every((p) => /^\/[a-zA-Z0-9_./-]+$/.test(p))
  )
    throw new Error('Проверьте псевдоним SSH и абсолютные пути слота');
  const token = await bridgeToken(target);
  signal?.throwIfAborted();
  const child = spawn(
    'ssh',
    ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=4', host, node, entry, target.socket],
    { signal, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('Нет подтверждения от программы слота'))));
  });
  child.stderr.resume();
  async function* input() {
    yield Buffer.from(JSON.stringify({ ...request, token }) + '\n');
    if (file) yield* fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  }
  const receive = async () => {
    const chunks = [];
    let total = 0;
    for await (const chunk of child.stdout) {
      total += chunk.length;
      if (total > (request.bytes ? 64 : 16) * 1024 ** 2) throw new Error('Слишком большой ответ слота');
      chunks.push(chunk);
    }
    const answer = Buffer.concat(chunks);
    return request.bytes ? answer : JSON.parse(answer);
  };
  try {
    const [answer] = await Promise.all([receive(), done, pipeline(input(), child.stdin, { signal })]);
    return answer;
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
}

export async function slotCommand(socket, stream) {
  // Строка заголовка содержит ключ только в stdin. За ней может идти ровно один blob.
  const iterator = stream[Symbol.asyncIterator]();
  let header = Buffer.alloc(0);
  while (!header.includes(10)) {
    const { value, done } = await iterator.next();
    if (done || header.length > 16384) throw new Error('Нет заголовка слота');
    header = Buffer.concat([header, value]);
  }
  const end = header.indexOf(10);
  if (end > 16384) throw new Error('Слишком длинный заголовок слота');
  const { token, path, method, body, bytes, size } = JSON.parse(header.subarray(0, end));
  const blob = /^\/blobs\/([0-9a-f]{64})$/.exec(path);
  if (method === 'PUT' && blob) {
    async function* chunks() {
      yield header.subarray(end + 1);
      for await (const chunk of iterator) yield chunk;
    }
    return bridgeUpload(socket, Readable.from(chunks()), { token, sha256: blob[1], size });
  }
  const get =
    method === 'GET' &&
    (blob ||
      /^\/(slot|jobs\/stand-[0-9a-f-]+(\/(log|files|artifacts)(\/[^?]+)?)?|reports\/stand-[0-9a-f-]+(\/content)?)(\?.*)?$/.test(
        path,
      ));
  const post = method === 'POST' && /^\/jobs(\/stand-[0-9a-f-]+\/cancel)?$/.test(path);
  if ((!get && !post) || path.includes('..') || path.includes('\\') || (bytes && !get))
    throw new Error('Недопустимый запрос слота');
  return (bytes ? bridgeRequestBytes : bridgeRequest)(socket, { path: '/bridge' + path, token, method, body });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await slotCommand(process.argv[2], process.stdin);
    process.stdout.write(Buffer.isBuffer(result) ? result : JSON.stringify(result));
  } catch {
    process.stderr.write('Запрос слота не выполнен\n');
    process.exitCode = 1;
  }
}
