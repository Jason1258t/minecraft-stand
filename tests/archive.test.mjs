import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { releaseArchive, gzipFixed } from '../archive.mjs';
import { extractReleaseArchive } from '../untar.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('gzipFixed детерминирован и корректен для zlib', () => {
  const input = Buffer.from('повторяющиеся данные '.repeat(40000));
  const bytes = gzipFixed(input);
  assert.equal(gzipFixed(input).equals(bytes), true);
  assert.equal(bytes[9], 3); // байт ОС = Unix, не зависит от машины сборки
  assert.equal(
    bytes.subarray(4, 8).every((b) => b === 0),
    true,
  ); // время в заголовке нулевое
  assert.equal(gunzipSync(bytes).equals(input), true); // распаковка стандартным zlib
});

test('архив выпуска: два сборки побайтово совпадают, распаковка одинаковая', async () => {
  const a = await releaseArchive(root);
  const b = await releaseArchive(root);
  assert.equal(a.sha256, b.sha256);
  assert.ok(a.bytes.equals(b.bytes));
  assert.equal(a.bytes[9], 3);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-archive-'));
  for (const [name, archive] of [
    ['a', a],
    ['b', b],
  ]) {
    const file = path.join(temp, `${name}.tar.gz`);
    await fs.writeFile(file, archive.bytes);
    await extractReleaseArchive(file, path.join(temp, name));
  }
  const trees = await Promise.all(
    ['a', 'b'].map(async (name) => {
      const files = (await fs.readdir(path.join(temp, name), { recursive: true })).sort();
      return files.map(async (item) => {
        const stat = await fs.lstat(path.join(temp, name, item));
        if (!stat.isFile()) return `${item}/`;
        return `${item} ${createHash('sha256')
          .update(await fs.readFile(path.join(temp, name, item)))
          .digest('hex')}`;
      });
    }),
  );
  const [left, right] = await Promise.all(trees.map((list) => Promise.all(list)));
  assert.deepEqual(left, right);
  assert.ok(left.length >= a.entries);
  await fs.rm(temp, { recursive: true, force: true });
});
