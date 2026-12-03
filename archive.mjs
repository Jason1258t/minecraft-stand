/**
 * Воспроизводимый архив выпуска: только файлы инструмента, фиксированные имена и время в заголовках, поэтому
 * один и тот же код даёт одинаковый SHA256 на любой машине. Так перенос не зависит ни от репозитория, ни от git.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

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
        (name.endsWith('.mjs') || name.endsWith('.md') || name === 'package.json' || name.endsWith('.java'))
      )
        files.push(rel);
    }
  };
  await walk(root);
  return files;
}

function header(name, size, mode, type = '0') {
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
  for (const directory of [...directories].sort()) parts.push(header(`${base}/${directory}/`, 0, DIR_MODE, '5'));
  for (const file of files) {
    const bytes = await fs.readFile(path.join(root, file));
    parts.push(header(`${base}/${file}`, bytes.length, MODE), bytes, padding(bytes.length));
  }
  parts.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(parts);
  const bytes = gzipSync(tar, { level: 9 });
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    name: `${base}.tar.gz`,
    entries: files.length,
  };
}
