import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactStore } from '../store.mjs';
import { readArtifact, readBounded, sha256, MAX_ARTIFACT_BYTES } from '../artifact-v1.mjs';
import { handleArtifacts } from '../control-v1.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('Привязка файла и лимита, запрет переходов, ссылок и подмены', async (t) => {
  const root = await fixture(t);
  const bytes = Buffer.alloc(MAX_ARTIFACT_BYTES, 97);
  const ref = { size: bytes.length, sha256: sha256(bytes) };
  const file = path.join(root, 'logs', 'probe');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, bytes);
  assert.deepEqual(await readArtifact(root, 'logs/probe', ref), bytes);
  await fs.symlink(file, path.join(root, 'link'));
  await fs.symlink(path.dirname(file), path.join(root, 'dir'));
  for (const name of ['link', 'dir/probe', 'logs/../logs/probe', 'logs//probe', '/logs/probe', 'logs', 'logs\\probe'])
    await assert.rejects(readBounded(root, name, bytes.length));
  await assert.rejects(readArtifact(root, 'logs/probe', { ...ref, sha256: '0'.repeat(64) }));
  await fs.appendFile(file, 'x');
  await assert.rejects(readArtifact(root, 'logs/probe', ref));
  await assert.rejects(readArtifact(root, 'logs/probe', { ...ref, size: bytes.length + 1 }));
  await fs.link(file, path.join(root, 'other'));
  await assert.rejects(readBounded(root, 'logs/probe', bytes.length + 1));
});

test('Сокет worker выдаёт только закреплённый кадр своего задания', async (t) => {
  const root = await fixture(t);
  const store = new ArtifactStore(path.join(root, 'store'));
  const job = {
    id: 'stand-abc',
    runId: 'demo-1',
    ref: { sha256: 'a'.repeat(64) },
    steps: [{ id: 'a', kind: 'client' }],
    state: 'done',
  };
  const base = path.join(root, 'jobs', job.id, 'results', job.runId);
  const dir = path.join(base, 'a', 'frames');
  await fs.mkdir(dir, { recursive: true });
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  await fs.writeFile(path.join(dir, 'game.png'), bytes);
  await fs.writeFile(path.join(dir, 'password.txt'), 'не передавать');
  const outputs = { frames: await store.captureTree(dir), world: {} };
  await fs.writeFile(
    path.join(base, 'result.json'),
    JSON.stringify({ runId: job.runId, job: job.ref, steps: [{ step: 'a', outputs }] }),
  );
  const call = async (suffix = '', method = 'GET') => {
    const reply = {
      statusCode: 200,
      setHeader(k, v) {
        this[k] = v;
      },
      end(b) {
        this.bytes = b;
      },
    };
    await handleArtifacts({
      root,
      store,
      job,
      method,
      url: new URL('http://worker/jobs/' + job.id + '/artifacts' + suffix),
      reply,
    });
    assert.equal(reply['Cache-Control'], 'no-store');
    return reply;
  };
  const { files } = JSON.parse((await call()).bytes);
  assert.equal(files.length, 1);
  assert.deepEqual(Object.keys(files[0]), ['id', 'name', 'step', 'size', 'sha256']);
  const id = '/' + files[0].id;
  assert.deepEqual((await call(id)).bytes, bytes);
  for (const suffix of ['/game.png', '?file=x', id + '?file=x', '/' + 'b'.repeat(64)])
    assert.equal((await call(suffix)).statusCode, 404);
  assert.equal((await call(id, 'POST')).statusCode, 404);
  job.state = 'running';
  assert.equal((await call(id)).statusCode, 404);
  job.state = 'done';
  await fs.writeFile(path.join(dir, 'game.png'), Buffer.alloc(8));
  assert.equal((await call(id)).statusCode, 404);
});
