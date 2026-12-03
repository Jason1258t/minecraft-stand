/**
 * Распаковка архива выпуска без системного tar: gzip и простой ustar со сверкой контрольной суммы
 * заголовка. Системный tar на части хостов не работает (например, Linux без openat2), поэтому выпуск
 * распаковывается тем же кодом, который его собрал.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;

function parseOctal(buffer) {
  const text = buffer.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('Неверное число в заголовке архива');
  return parseInt(text, 8);
}

/** Контрольная сумма заголовка: поле считается заполненным пробелами (обычный ustar) либо знаковыми байтами (старый GNU). */
function checksums(block) {
  let spaces = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    spaces += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return [spaces, signed];
}

/**
 * Элементы архива: только обычные файлы и каталоги. Длинные имена, ссылки и устройства отклоняются —
 * архив выпуска их не содержит, а произвольный вход распаковывать нельзя.
 */
export async function extractReleaseArchive(archive, destination) {
  const bytes = gunzipSync(await fs.readFile(archive));
  const entries = [];
  let offset = 0;
  while (offset + BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const stored = parseOctal(header.subarray(148, 156));
    const [spaces, signed] = checksums(header);
    if (stored !== spaces && stored !== signed) throw new Error(`Повреждён заголовок архива: ${offset / BLOCK}`);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const type = String.fromCharCode(header[156] || 0x30);
    const size = parseOctal(header.subarray(124, 136));
    const mode = parseOctal(header.subarray(100, 108)) & 0o777;
    const full = prefix ? `${prefix}/${name}` : name;
    offset += BLOCK;
    // Каталог в выпусках до 0.9.0 помечен признаком обычного файла, но имя оканчивается слэшем.
    if (type === '5' || ((type === '0' || type === '\0') && full.endsWith('/'))) {
      entries.push({ path: full.replace(/\/+$/, ''), type: 'directory', mode });
      continue;
    }
    if (type !== '0' && type !== '\0') throw new Error(`Неподдерживаемый элемент архива: ${full}`);
    entries.push({ path: full, type: 'file', mode, size, start: offset });
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  const root = path.resolve(destination);
  await fs.mkdir(root, { recursive: true });
  for (const entry of entries) {
    if (!entry.path) throw new Error('Элемент архива без имени');
    const target = path.resolve(root, entry.path);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Путь вне каталога: ${entry.path}`);
    if (entry.type === 'directory') {
      await fs.mkdir(target, { recursive: true });
      await fs.chmod(target, entry.mode || 0o755);
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes.subarray(entry.start, entry.start + entry.size));
    await fs.chmod(target, entry.mode || 0o644);
  }
  return entries.map(({ path: item, type }) => ({ path: item, type }));
}
