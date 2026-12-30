/** Чтение только из закрытого корня источника. Имя берётся из политики или индекса, не из запроса. */
import fs from 'node:fs/promises';
import { constants as flags } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_ARTIFACT_BYTES = 2 ** 21;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function requireFile(ok) {
  if (!ok) throw new Error('Файл недоступен или не совпал с индексом');
}

async function openFile(root, relative) {
  const parts = relative.split('/');
  requireFile(parts.every((part) => part && part !== '.' && part !== '..' && !/[\\\x00-\x1f]/.test(part)));
  const base = path.resolve(root);
  requireFile((await fs.lstat(base)).isDirectory());
  const real = await fs.realpath(base);
  const read = flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK;
  // Darwin запрещает ссылки сразу во всех компонентах (O_NOFOLLOW_ANY из sys/fcntl.h).
  if (process.platform === 'darwin')
    return fs.open(path.join(real, relative), flags.O_RDONLY | flags.O_NONBLOCK | 0x20000000);
  requireFile(process.platform === 'linux');
  // Закрепляем каждый каталог дескриптором, включая случай подмены имени во время обхода.
  let dir = await fs.open(real, read | flags.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      const previous = dir;
      dir = await fs.open(`/proc/self/fd/${previous.fd}/${part}`, read | flags.O_DIRECTORY);
      await previous.close();
    }
    return await fs.open(`/proc/self/fd/${dir.fd}/${parts.at(-1)}`, read);
  } finally {
    await dir.close();
  }
}

export async function readBounded(root, relative, limit) {
  requireFile(Number.isSafeInteger(limit) && limit > 0 && limit <= 64 * 1024 * 1024);
  const file = await openFile(root, relative);
  try {
    const before = await file.stat({ bigint: true });
    requireFile(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= limit);
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      requireFile(bytesRead > 0);
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    requireFile(before.ctimeNs === after.ctimeNs && before.size === after.size && after.nlink === 1n);
    return bytes;
  } finally {
    await file.close();
  }
}

export function verifyArtifact(bytes, { size, sha256: expected }) {
  requireFile(
    Buffer.isBuffer(bytes) &&
      bytes.length === size &&
      size > 0 &&
      size <= MAX_ARTIFACT_BYTES &&
      sha256(bytes) === expected,
  );
  return bytes;
}

export async function readArtifact(root, relative, expected) {
  requireFile(expected.size <= MAX_ARTIFACT_BYTES);
  return verifyArtifact(await readBounded(root, relative, expected.size), expected);
}
