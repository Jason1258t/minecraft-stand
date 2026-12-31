import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { request, createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHistory } from '../history.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';

const ref = 'a'.repeat(64),
  secret = 'private-marker';
const post = (socket, path, body) => workerRequest(socket, { method: 'POST', path, body });
async function fixture(t) {
  const base = await fs.mkdtemp('/tmp/history-');
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const start = async (name, count, sources = {}, through = count) => {
    const root = base + '/' + name,
      socket = root + '/worker.sock',
      ids = [];
    for (let i = 1; i <= count; i++) {
      const id = 'stand-' + randomUUID(),
        dir = root + '/jobs/' + id;
      ids.push(id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        dir + '/job.json',
        JSON.stringify({
          number: i,
          id,
          key: 'issue-' + i,
          ref: { sha256: ref },
          name: 'test',
          note: 'Dev #1205.3 ' + secret,
          by: secret,
          peer: i === 1 ? 'mine' : 'another',
          state: 'done',
          verdict: 'passed',
          binding: { nodeId: 'mac' },
          createdAt: new Date(1700000000000 + i).toISOString(),
        }),
      );
    }
    await fs.writeFile(root + '/role.json', JSON.stringify({ role: 'pool' }));
    const worker = {
      memoryMiB: 64,
      capabilities: [],
      pool: { nodes: [{ nodeId: 'mac' }] },
      history: { epoch: name, through, sources },
    };
    let controller, done;
    async function boot() {
      controller = new AbortController();
      done = serveQueue({ root, worker, signal: controller.signal });
      for (let i = 0; i < 200; i++) {
        if ((await workerRequest(socket).catch(() => null))?.ready) return;
        await delay(15);
      }
      throw Error('Нет очереди');
    }
    const stop = async () => {
      controller.abort();
      await done;
    };
    await boot();
    return { ids, socket, stop, boot, search: (body) => post(socket, '/history', body) };
  };
  return { base, start };
}
test('Два пула, более ста заданий, точный ключ вне первой страницы, дубликат и рестарт', async (t) => {
  const { base, start } = await fixture(t);
  const b = await start('second', 2);
  const a = await start('first', 105, { second: { socket: b.socket } });
  try {
    const jobs = await workerRequest(a.socket, { path: '/jobs' });
    assert.equal(jobs.jobs.length, 100);
    assert.equal((await workerRequest(a.socket, { path: '/jobs?before=' + jobs.nextBefore })).jobs.length, 5);
    assert.equal((await post(a.socket, '/lookup', { key: 'issue-1' })).job.id, a.ids[0]);
    const own = await post(a.socket, '/history/peer', { peer: 'mine', q: {} });
    assert.deepEqual(
      own.jobs.map((j) => j.id),
      [a.ids[0]],
    );
    assert.equal((await post(a.socket, '/history/peer', { peer: 'mine', q: { key: 'issue-2' } })).outcome, 'unknown');
    const result = await a.search({ key: 'issue-1' });
    assert.equal(result.outcome, 'found');
    assert.equal(result.total, 2);
    assert.equal(result.conflict, true);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(result).includes('issue-1'));
    const q = {
      dev: '1205.3',
      name: 'test',
      nodeId: 'mac',
      status: 'passed',
      ref,
      sort: 'asc',
      from: '2023-11-14T00:00:00Z',
      to: '2023-11-15T00:00:00Z',
      limit: 19,
    };
    const first = await a.search(q);
    assert.equal((await a.search({ ...q, sort: 'desc', cursor: first.cursor })).outcome, 'unknown');
    assert.equal((await a.search({ ...q, cursor: first.cursor + 'a' })).outcome, 'unknown');
    assert.equal((await a.search({ from: '2023-11-14T22:13:20.001Z', to: '2023-11-14T22:13:20.002Z' })).total, 2);
    assert.equal((await a.search({ nodeId: 'windows' })).total, 0);
    assert.equal((await a.search({ status: 'queued' })).total, 0);
    await assert.rejects(a.search({ from: '2023-02-31T00:00:00Z' }));
    let page = first,
      all = [...page.jobs];
    while (page.cursor) {
      page = await a.search({ ...q, cursor: page.cursor });
      all.push(...page.jobs);
    }
    assert.equal(new Set(all.map((j) => j.id)).size, 107);
    assert.deepEqual(
      all.map((j) => j.createdAt),
      all.map((j) => j.createdAt).sort(),
    );
    assert.equal((await a.search({ dev: '120' })).outcome, 'not_found_verified');
    assert.equal((await a.search({ id: a.ids[0] })).jobs[0].source, 'pool');
    assert.equal((await a.search({ key: 'issue-1', sources: ['second'] })).total, 1);
    assert.equal((await a.search({ key: 'never', sources: ['legacy'] })).outcome, 'unknown');
    await assert.rejects(a.search({ socket: '/tmp/other' }));
    await assert.rejects(a.search({ limit: 101 }));
    await fs.writeFile(
      base + '/target.json',
      JSON.stringify({ kind: 'local', socket: a.socket, storeRoot: base + '/first/store' }),
    );
    const cli = spawn(process.execPath, ['cli.mjs', 'history', '--target', base + '/target.json']);
    cli.stdin.end(JSON.stringify({ id: a.ids[0] }));
    assert.equal(JSON.parse(Buffer.concat(await cli.stdout.toArray())).jobs[0].id, a.ids[0]);
    await a.stop();
    await a.boot();
    assert.equal((await a.search({ ...q, cursor: first.cursor })).outcome, 'unknown');
    assert.equal((await a.search({ key: 'issue-1' })).total, 2);
    assert.equal((await post(a.socket, '/lookup', { key: 'issue-1' })).job.id, a.ids[0]);
    const req = request({ socketPath: a.socket, path: '/jobs', method: 'POST' });
    req.on('error', () => {});
    req.write('{');
    try {
      await workerRequest(a.socket);
      assert.equal((await a.search({ key: 'missing' })).outcome, 'unknown');
    } finally {
      req.end('}');
    }
    await b.stop();
    assert.equal((await a.search({ key: 'missing' })).outcome, 'unknown');
    assert.equal((await a.search({ key: 'issue-1' })).coverage, 'partial');
  } finally {
    await a.stop();
    await b.stop();
  }
});
test('Старый SDK, неполная очередь и архив legacy с потерянной квитанцией не подтверждают отсутствие', async (t) => {
  const { base, start } = await fixture(t);
  const legacy = '20261231-000000-aaaa',
    dir = base + '/old/jobs/' + legacy;
  await fs.mkdir(dir + '/standalone', { recursive: true });
  const write = (file, body) => fs.writeFile(dir + '/' + file, JSON.stringify(body));
  await write('job.json', {
    id: legacy,
    state: 'running',
    createdAt: '2026-12-31T00:00:00.000Z',
    kind: 'server',
    note: '#1205.3',
    env: { token: secret },
  });
  await write('submission.json', { schema: 1, id: legacy, sha256: ref, key: 'lost' });
  const grant = base + '/grant.json';
  const allow = (until) =>
    fs.writeFile(grant, JSON.stringify({ kind: 'frontend', root: base + '/old', nodeId: 'home-server', until }), {
      mode: 0o600,
    });
  await allow(Date.now() + 60000);
  const standalone = base + '/worker',
    remote = 'stand-' + randomUUID();
  await fs.mkdir(standalone + '/jobs/' + remote, { recursive: true });
  await fs.writeFile(
    standalone + '/jobs/' + remote + '/job.json',
    JSON.stringify({
      id: remote,
      key: 'standalone-only',
      state: 'done',
      name: 'test',
      createdAt: '2026-12-31T00:00:00Z',
      ref: { sha256: ref },
      note: '#99',
      output: secret,
    }),
  );
  await fs.writeFile(
    base + '/sdk.json',
    JSON.stringify({ root: standalone, kind: 'worker', nodeId: 'home-server', until: Date.now() + 60000 }),
    { mode: 0o600 },
  );
  const old = createServer((req, res) => res.end('{"jobs":[],"outcome":"not_found_verified"}'));
  old.listen(base + '/old.sock');
  await once(old, 'listening');
  const a = await start(
    'first',
    1,
    { sdk: { legacyGrant: base + '/sdk.json' }, legacy: { legacyGrant: grant }, old: { socket: base + '/old.sock' } },
    2,
  );
  try {
    const direct = await a.search({ key: 'standalone-only' });
    assert.equal(direct.jobs[0].id, remote);
    assert.equal(direct.jobs[0].source, 'sdk');
    assert.equal(direct.jobs[0].submission, 'confirmed');
    assert.ok(!JSON.stringify(direct).includes(secret));
    const result = await a.search({ sources: ['legacy'], key: 'lost' });
    assert.equal(result.jobs[0].id, legacy);
    assert.equal(result.jobs[0].submission, 'outcome_unknown');
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.equal(result.coverage, 'partial');
    assert.equal((await a.search({ sources: ['old'] })).outcome, 'unknown');
    assert.equal((await a.search({ sources: ['pool'], key: 'none' })).outcome, 'unknown');
    await write('standalone/submitted.json', {
      job: { id: 'stand-' + randomUUID(), key: 'lost', ref: { sha256: ref } },
    });
    assert.equal((await a.search({ key: 'lost' })).jobs[0].submission, 'confirmed');
    await fs.chmod(grant, 0o644);
    assert.equal((await a.search({ sources: ['legacy'], key: 'lost' })).outcome, 'unknown');
    await fs.chmod(grant, 0o600);
    await fs.symlink(dir + '/job.json', dir + '/standalone/prepared.json');
    assert.equal((await a.search({ sources: ['legacy'] })).scopes[0].skipped, 1);
    await allow(Date.now() - 1);
    assert.equal((await a.search({ sources: ['legacy'], key: 'lost' })).outcome, 'unknown');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['job.json', 'standalone', 'submission.json']);
  } finally {
    await a.stop();
    old.close();
  }
});

test('Истёкший курсор не становится подтверждением отсутствия', async (t) => {
  const jobs = new Map(
    [1, 2].map((n) => [
      'job-' + n,
      { id: 'job-' + n, name: 'case', state: 'queued', ref: { sha256: ref }, createdAt: '2026-01-01T00:00:00Z' },
    ]),
  );
  const history = createHistory({ jobs, worker: {}, identity: { version: 'test', sha256: ref }, busy: () => false });
  const first = await history.search({ limit: 1 });
  assert.ok(first.cursor);
  const later = Date.now() + 301000;
  t.mock.method(Date, 'now', () => later);
  const next = await history.search({ limit: 1, cursor: first.cursor });
  assert.equal(next.outcome, 'unknown');
  assert.match(next.reason, /Курсор/);
});
