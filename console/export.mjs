import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { tarHeader } from '../archive.mjs';
import { canonicalJson } from '../contract.mjs';
import { relativeFile } from '../files.mjs';

async function* member(name, size, source, sha256, mode = 0o644) {
  relativeFile(name);
  if (Buffer.byteLength(name) > 100) {
    const value = ' path=' + name + '\n';
    let length = Buffer.byteLength(value);
    while (length !== Buffer.byteLength(length + value)) length = Buffer.byteLength(length + value);
    yield tarHeader('PaxHeader', length, 0o644, 'x');
    yield Buffer.from(length + value);
    yield Buffer.alloc((512 - (length % 512)) % 512);
    name = 'world/' + sha256;
  }
  yield tarHeader(name, size, mode);
  const hash = createHash('sha256');
  let received = 0;
  for await (const chunk of source) {
    received += chunk.length;
    if (received > size) throw new Error('Файл вырос при чтении');
    hash.update(chunk);
    yield chunk;
  }
  if (received !== size || (sha256 && hash.digest('hex') !== sha256)) throw new Error('Архив не совпал с квитанцией');
  yield Buffer.alloc((512 - (size % 512)) % 512);
}

async function* contents({ job, store, world, file }) {
  const metadata = Buffer.from(canonicalJson(JSON.parse(JSON.stringify(job))));
  yield* member('receipt.json', metadata.length, [metadata]);
  if (world) {
    const tree = await store.tree(world);
    const manifest = Buffer.from(canonicalJson(tree));
    yield* member('manifest.json', manifest.length, [manifest], world.sha256);
    for (const entry of tree.files) {
      const source = fs.createReadStream(store.file(entry), { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
      yield* member('world/' + entry.path, entry.size, source, entry.sha256, entry.executable ? 0o755 : 0o644);
    }
  } else {
    for (const entry of job.files) {
      const { data, checksum } = await file(job.id, entry.id);
      yield* member(entry.id + '/' + entry.name, data.length, [data], checksum);
    }
  }
  yield Buffer.alloc(1024);
}

export async function exportArchive(reply, spec) {
  const name = spec.world ? 'world' : 'report';
  reply.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="${spec.job.id}-${name}.tar.gz"`,
  });
  let bytes = 0;
  await pipeline(
    contents(spec),
    createGzip({ level: 1 }),
    async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        yield chunk;
      }
    },
    reply,
  );
  return bytes;
}
