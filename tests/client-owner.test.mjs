import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { freezeJob } from '../bundle.mjs';
import { ArtifactStore } from '../store.mjs';

for (const mode of ['open', 'cancel', 'other', 'timeout', 'busy'])
  test('Единственный исполнитель окна · ' + mode, async (t) => {
    const root = await fs.realpath(await fs.mkdtemp('/tmp/stand-owner-'));
    const socket = root + '/worker.sock',
      entry = root + '/fixture.mjs',
      marker = root + '/entered';
    const store = new ArtifactStore(root + '/store');
    await store.init();
    const tree = { directory: 'empty' };
    await fs.mkdir(root + '/empty');
    const { ref } = await freezeJob(
      {
        schemaVersion: 1,
        id: 'fixture',
        basePack: tree,
        candidate: tree,
        environment: {
          minecraft: { version: 'test', distribution: tree },
          loader: { version: 'test', distribution: tree },
          java: { version: 'test', distribution: tree },
        },
        resources: { memoryMiB: 64, capabilities: ['display'] },
        limits: { totalSeconds: 30, prepareSeconds: 10 },
        steps: [
          {
            id: 'one',
            kind: 'client',
            backend: 'minecraft-client',
            after: [],
            timeoutSeconds: 10,
            client: { version: 'fixture' },
            checks: [{ type: 'process-exit', id: 'exit' }],
            artifacts: ['logs'],
          },
        ],
      },
      store,
      { base: root },
    );
    const fixture = [
      "import fs from 'node:fs';",
      'import {runClientOwner} from ' + JSON.stringify(new URL('../client-owner.mjs', import.meta.url).href) + ';',
      'const [root,id]=process.argv.slice(2);',
      "await runClientOwner({root,id,actor:'owner',client:'A',ref:" +
        JSON.stringify(ref.sha256) +
        ',timeoutMs:' +
        (mode === 'timeout' ? 300 : 5000) +
        ',',
      "run:async (ref,options,lease,validate)=>{ validate();fs.writeFileSync(root+'/entered',JSON.stringify({id,lease,pid:process.pid}),{flag:'wx'});console.log('{}'); }});",
    ];
    await fs.writeFile(entry, fixture.join('\n'));
    const controller = new AbortController();
    const locks = [];
    const queue = serveQueue({
      root,
      worker: { memoryMiB: 128, capabilities: ['display'] },
      signal: controller.signal,
      clientOwner: { ref: ref.sha256, entry },
      acquireSlot: (id) => {
        if (mode === 'busy') throw Error('Занято');
        locks.push(id);
        return () => locks.push('closed');
      },
    });
    t.after(async () => {
      controller.abort();
      await queue;
      await fs.rm(root, { recursive: true, force: true });
    });
    const until = async (fn) => {
      for (let i = 0; i < 200; i++) {
        if (await fn()) return;
        await delay(30);
      }
      assert.fail('Нет изменения состояния');
    };
    await until(async () => (await workerRequest(socket).catch(() => null))?.ready);
    const post = (path, body) => workerRequest(socket, { path, method: 'POST', body });
    const input = { ref, key: 'once' };
    const {
      job: { id },
    } = await post('/jobs', input);
    const state = async () => JSON.parse(await fs.readFile(root + '/jobs/' + id + '/job.json', 'utf8')).state;
    if (mode !== 'busy') {
      await until(async () => (await state()) === 'running');
      const reserve = await post('/control', {
        action: 'reserve',
        actor: 'owner',
        client: mode === 'other' ? 'B' : 'A',
        minutes: 1,
        revision: 0,
        id,
      });
      await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
      if (mode === 'open')
        await post('/control', { action: 'open', actor: 'owner', revision: reserve.revision, lease: reserve.lease.id });
      if (mode === 'cancel') await post('/jobs/' + id + '/cancel', {});
    }
    await until(async () => ['done', 'error', 'cancelled'].includes(await state()));
    assert.equal(await state(), mode === 'open' ? 'done' : mode === 'cancel' ? 'cancelled' : 'error');
    assert.equal((await post('/jobs', input)).job.id, id);
    await assert.rejects(post('/jobs', { ...input, key: 'repeat' }));
    if (mode === 'open') {
      const record = JSON.parse(await fs.readFile(marker, 'utf8'));
      assert.equal(record.pid, JSON.parse(await fs.readFile(root + '/jobs/' + id + '/runner.json', 'utf8')).pid);
      assert.ok(record.lease.openedAt);
      assert.equal(record.lease.job, id);
    } else await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
    assert.deepEqual(locks, mode === 'busy' ? [] : [id, 'closed']);
  });
