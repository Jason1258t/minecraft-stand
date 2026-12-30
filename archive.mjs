/**
 * Воспроизводимый архив выпуска: только файлы инструмента, фиксированные имена и время в заголовках, поэтому
 * один и тот же код даёт одинаковый SHA256 на любой машине. Так перенос не зависит ни от репозитория, ни от git.
 * Gzip пишется без сжатия (сохранённые блоки deflate): deflate из node:zlib не воспроизводим между машинами —
 * сборки Node с разным zlib (официальные бинарники и, например, Homebrew) дают
 * на одних входных данных разные байты потока. Сохранённые блоки — чистое форматирование и зависят только от кода.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MTIME = 0;
const MODE = 0o644;
const DIR_MODE = 0o755;

/** Файлы выпуска: код, документация, Java-исходники снимка экрана; без README-черновиков и node_modules. */
export async function releaseFiles(root) {
  const files = [];
  const walk = async (directory, prefix = '') => {
    for (const name of (await fs.readdir(directory)).sort()) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(directory, name);
      const stat = await fs.lstat(full);
      if (stat.isDirectory()) await walk(full, rel);
      else if (
        stat.isFile() &&
        (['console/index.html', 'console/app.js', 'console/style.css'].includes(rel) ||
          name === 'windows-host.ps1' ||
          name.endsWith('.mjs') ||
          name.endsWith('.md') ||
          name === 'package.json' ||
          name.endsWith('.java'))
      )
        files.push(rel);
    }
  };
  await walk(root);
  return files;
}

export function tarHeader(name, size, mode, type = '0') {
  if (Buffer.byteLength(name) > 100 || size > 0o77777777777)
    throw new Error('Слишком длинное имя или размер файла в tar');
  const block = Buffer.alloc(512, 0);
  block.write(name.slice(0, 100), 0, 'utf8');
  block.write(mode.toString(8).padStart(7, '0'), 100, 'utf8');
  block.write('0000000', 108, 'utf8'); // uid
  block.write('0000000', 116, 'utf8'); // gid
  block.write(size.toString(8).padStart(11, '0'), 124, 'utf8');
  block.write(MTIME.toString(8).padStart(11, '0'), 136, 'utf8');
  block.write('        ', 148, 'utf8'); // контрольная сумма считается по пробелам
  block.write(type, 156, 'utf8');
  block.write('ustar\0', 257, 'utf8');
  block.write('00', 263, 'utf8');
  block.write('root', 265, 'utf8');
  block.write('root', 297, 'utf8');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0'), 148, 'utf8');
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

const padding = (size) => Buffer.alloc((512 - (size % 512)) % 512, 0);

// Таблица CRC32 (полином 0xedb88320) фиксирована кодом, поэтому контрольная сумма не зависит от машины.
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

const CHUNK = 0xffff;

/** Детерминированный gzip (RFC 1952): нулевое время, байт ОС = Unix, сохранённые блоки deflate (RFC 1951), CRC32 и длина. */
export function gzipFixed(input) {
  const parts = [Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3])];
  const blocks = Math.max(1, Math.ceil(input.length / CHUNK)); // пустой вход — один финальный пустой блок
  for (let index = 0; index < blocks; index++) {
    const chunk = input.subarray(index * CHUNK, Math.min((index + 1) * CHUNK, input.length));
    const block = Buffer.allocUnsafe(5 + chunk.length);
    block[0] = index === blocks - 1 ? 1 : 0; // BFINAL, BTYPE = 00 (сохранённый блок)
    block.writeUInt16LE(chunk.length, 1);
    block.writeUInt16LE(~chunk.length & 0xffff, 3);
    chunk.copy(block, 5);
    parts.push(block);
  }
  parts.push(Buffer.alloc(8));
  const bytes = Buffer.concat(parts);
  bytes.writeUInt32LE(crc32(input), bytes.length - 8);
  bytes.writeUInt32LE(input.length % 2 ** 32, bytes.length - 4);
  return bytes;
}

/** tar.gz выпуска: → { bytes, sha256, name, entries } */
export async function releaseArchive(root, { prefix = null } = {}) {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const files = await releaseFiles(root);
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  const base = prefix ?? `minecraft-stand-${pkg.version}`;
  const parts = [];
  // Каталоги помечаются признаком каталога ('5'): иначе часть распаковщиков считает их файлами.
  for (const directory of [...directories].sort()) parts.push(tarHeader(`${base}/${directory}/`, 0, DIR_MODE, '5'));
  for (const file of files) {
    const bytes = await fs.readFile(path.join(root, file));
    parts.push(tarHeader(`${base}/${file}`, bytes.length, MODE), bytes, padding(bytes.length));
  }
  parts.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(parts);
  const bytes = gzipFixed(tar);
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    name: `${base}.tar.gz`,
    entries: files.length,
  };
}
