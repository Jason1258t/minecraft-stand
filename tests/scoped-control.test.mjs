import test from 'node:test';
import { changeControl } from '../dispatch.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { openControl, controlReceipt, ownedJvm } from '../scoped-control.mjs';
import { serveControl, requestControl } from '../scoped-socket.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stand-slot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const grant = {
    lease: 'a',
    generation: 2,
    actor: 'owner',
    ref: 'a'.repeat(64),
    permit: 'one',
    run: 'run1',
    kind: 'fixture',
    until: Date.now() + 30000,
  };
  const lease = {
    id: 'a',
    since: 2,
    actor: 'owner',
    ref: grant.ref,
    job: 'run1',
    openedAt: Date.now(),
    until: grant.until,
  };
  const cmd = { lease: 'a', generation: 2, run: 'run1', action: 'sample', seq: 1 };
  let stops = 0,
    actions = 0;
  const host = { currentLease: () => lease, owned: () => true, stop: async () => ++stops === 1 };
  const profile = {
    supported: () => true,
    validate() {},
    check(op) {
      assert.equal(op.action, 'sample');
    },
    perform: async () => ++actions,
  };
  return { root, grant, lease, cmd, host, profile, counts: () => [actions, stops] };
}

test('Сверка допуска не расходует его. Запрет конфликтов окна, чужого владельца, PID, поколения и повтора', async (t) => {
  const f = fixture(t);
  assert.throws(() => ownedJvm({ pid: 1 }));
  assert.throws(() => openControl({ ...f, host: {} }), /unsupported/);
  assert.throws(() => openControl({ ...f, grant: { ...f.grant, until: Date.now() - 1 } }));
  assert.equal(openControl({ ...f, preflight: true }).supported, true);
  assert.deepEqual(fs.readdirSync(f.root), []);
  const c = openControl(f);
  assert.throws(() => openControl({ ...f, grant: { ...f.grant, permit: 'second' } }));
  await assert.rejects(c.request('other', f.cmd));
  for (const patch of [
    { pid: 1 },
    { generation: 3 },
    { run: 'other' },
    { lease: 'b' },
    { seq: 2 },
    { action: 'shell' },
  ])
    await assert.rejects(c.request('owner', { ...f.cmd, ...patch }));
  const first = c.request('owner', f.cmd);
  await assert.rejects(c.request('owner', f.cmd));
  await first;
  await assert.rejects(c.request('owner', f.cmd));
  await c.request('owner', { ...f.cmd, seq: 2, action: 'stop' });
  assert.equal(controlReceipt(f.root, f.grant, 'owner', 1).value, 1);
  assert.throws(() => controlReceipt(f.root, f.grant, 'other', 1));
  assert.throws(() => openControl(f));
  assert.deepEqual(f.counts(), [1, 1]);
  assert.match(fs.readFileSync(path.join(f.root, 'actions.jsonl'), 'utf8'), /denied/);
});

test('Отзыв и истечение закрывают слот независимо от отправителя', async (t) => {
  const f = fixture(t);
  const c = openControl(f);
  f.lease.closing = true;
  await assert.rejects(c.request('owner', f.cmd));
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(f.counts(), [0, 1]);
  await c.close();
});

test('Потерянный результат не повторяется после неопределённого действия', async (t) => {
  const f = fixture(t);
  f.profile.perform = () => {
    throw new Error('обрыв');
  };
  const c = openControl(f);
  await assert.rejects(c.request('owner', f.cmd), /обрыв/);
  assert.equal(controlReceipt(f.root, f.grant, 'owner', 1).state, 'unknown');
  assert.equal(controlReceipt(f.root, f.grant, 'owner', 2).state, 'absent');
  await assert.rejects(c.request('owner', f.cmd));
  assert.deepEqual(f.counts(), [0, 1]);
});

test('Закрытый сокет принимает только ключ окна, статус восстанавливает квитанцию', async (t) => {
  const f = fixture(t);
  const c = openControl(f);
  const token = randomBytes(32).toString('hex');
  const stop = await serveControl(f.root, c, 'owner', token);
  try {
    await assert.rejects(requestControl(f.root, f.cmd, '0'.repeat(64)));
    const receipt = await requestControl(f.root, f.cmd, token);
    assert.deepEqual(await requestControl(f.root, { ...f.cmd, action: 'status' }, token), receipt);
    assert.deepEqual(f.counts(), [1, 0]);
  } finally {
    await stop();
  }
  assert.ok(!fs.readFileSync(path.join(f.root, 'actions.jsonl'), 'utf8').includes(token));
});

test('Произвольное имя дисплея не разрешает доступ и запуск помощника', async () => {
  const { gameDisplayAction, hasGameDisplay } = await import('../display.mjs');
  const fake = { display: ':1', env: { DISPLAY: ':1' } };
  assert.equal(hasGameDisplay(fake), false);
  await assert.rejects(
    gameDisplayAction(fake, '/nonexistent/java', { type: 'frame' }, () => assert.fail()),
    /unsupported/,
  );
});

test('Отказ штатной остановки сохраняет блокировку до ручной сверки', async (t) => {
  const f = fixture(t);
  f.host.stop = () => false;
  const c = openControl(f);
  await assert.rejects(c.close());
  assert.ok(fs.existsSync(path.join(f.root, 'slot.lock')));
  assert.throws(() => openControl({ ...f, grant: { ...f.grant, permit: 'next' } }));
});

test('Окно очереди привязано к id и since независимо от revision', async (t) => {
  const f = fixture(t);
  const jobs = new Map([['run1', { id: 'run1', state: 'running', ref: { sha256: f.grant.ref } }]]);
  let state = { revision: 0 };
  const change = (action) => {
    state = changeControl(state, jobs, {
      action,
      id: 'run1',
      actor: 'owner',
      client: 'A',
      minutes: 1,
      lease: state.lease?.id,
      revision: state.revision,
    });
  };
  change('reserve');
  f.host.currentLease = () => state.lease;
  for (const o of [f.grant, f.cmd]) Object.assign(o, { lease: state.lease.id, generation: state.lease.since });
  assert.throws(() => openControl(f));
  change('open');
  const stale = path.join(f.root, 'control.sock');
  fs.writeFileSync(stale, '');
  assert.throws(() => openControl(f));
  fs.unlinkSync(stale);
  const c = openControl(f);
  change('checkpoint');
  await c.request('owner', f.cmd);
  state.lease.since--;
  await assert.rejects(c.request('owner', { ...f.cmd, seq: 2 }));
  await c.close();
  assert.deepEqual(f.counts(), [1, 1]);
});

test('Доверенный вызов клиента получает свой процесс, закрывается после выхода, адаптер его не видит', async (t) => {
  const { registerHooks } = await import('node:module');
  if (!registerHooks) return t.skip('Нужны синхронные хуки Node');
  const f = fixture(t);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './process.mjs' && context.parentURL.endsWith('minecraft-backends.mjs?fixture')) {
        const fixture = `export async function runProcess({onReady}) {
          let stopped = false;
          await onReady({stop:()=>stopped=true, exited:()=>false, signal:new AbortController().signal},{fixture:true});
          if(!stopped) throw new Error('Нет остановки');
          return {checks:[]};
        }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(fixture), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { minecraftClientBackend } = await import('../minecraft-backends.mjs?fixture');
  fs.mkdirSync(path.join(f.root, 'bin'));
  fs.writeFileSync(path.join(f.root, 'bin/java'), '');
  const order = [];
  const display = { env: {} };
  await minecraftClientBackend.run({
    game: f.root,
    java: f.root,
    step: { client: {} },
    resources: { memoryMiB: 64 },
    worker: { display: {} },
    state: { display, launch: { jvm: [], game: [] } },
    scenario: { readyText: 'fixture' },
    onReady: (hooks) => {
      assert.equal(hooks.child, undefined);
      order.push('adapter');
    },
    onClientReady: ({ child, display: actual }) => {
      assert.equal(child.fixture, true);
      assert.equal(actual, display);
      order.push('owner');
      return () => order.push('close');
    },
  });
  assert.deepEqual(order, ['adapter', 'owner', 'close']);
});

test('Профиль клиента проверяется до дисплея, подмена имени и UUID исключена', async (t) => {
  const { registerHooks } = await import('node:module');
  if (!registerHooks) return t.skip('Нужны синхронные хуки Node');
  const f = fixture(t);
  const marker = path.join(f.root, 'display-opened');
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (specifier === './display.mjs' && ctx.parentURL.endsWith('?profile')) {
        const body =
          "import fs from 'node:fs';export function captureFrame(){} export function startDisplay(){fs.writeFileSync(" +
          JSON.stringify(marker) +
          ",'fixture');return {env:{}}}";
        return { url: 'data:text/javascript,' + encodeURIComponent(body), shortCircuit: true };
      }
      return next(specifier, ctx);
    },
  });
  t.after(() => hooks.deregister());
  const { minecraftClientBackend } = await import('../minecraft-backends.mjs?profile');
  const { offlineUuid } = await import('../minecraft.mjs');
  const game = path.join(f.root, 'game'),
    dir = path.join(game, 'versions', 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture.jar'), '');
  const version = (extra) =>
    fs.writeFileSync(
      path.join(dir, 'fixture.json'),
      JSON.stringify({
        mainClass: 'game',
        arguments: { game: ['--username', '${auth_player_name}', '--uuid', '${auth_uuid}', ...extra] },
      }),
    );
  version([]);
  const profile = { player: 'PlayerOne', uuid: offlineUuid('PlayerOne') };
  const context = {
    game,
    state: {},
    worker: { display: { xvfb: 'fixture' } },
    step: { client: { version: 'fixture' } },
    prepareClient: () => profile,
  };
  const prepare = (patch) => minecraftClientBackend.prepare({ ...context, ...patch });
  await assert.rejects(
    prepare({
      prepareClient: () => {
        throw new Error('Нет состава');
      },
    }),
    /Нет состава/,
  );
  await assert.rejects(prepare({ prepareClient: () => ({ ...profile, uuid: offlineUuid('Other') }) }));
  await assert.rejects(prepare({ step: { client: { version: 'fixture', args: ['--username', 'Other'] } } }));
  version(['--uuid=duplicate']);
  await assert.rejects(prepare({}), /Аргументы/);
  assert.equal(fs.existsSync(marker), false);
  version([]);
  await prepare({});
  assert.equal(fs.readFileSync(marker, 'utf8'), 'fixture');
  assert.deepEqual(context.state.launch.game, ['--username', profile.player, '--uuid', profile.uuid]);
  await assert.rejects(prepare({ prepareClient: () => ({ ...profile, loopbackPort: 22 }) }));
  version(['--quickPlayMultiplayer', 'other']);
  await assert.rejects(prepare({ prepareClient: () => ({ ...profile, loopbackPort: 24500 }) }));
  version([]);
  await prepare({ prepareClient: () => ({ ...profile, loopbackPort: 24500, shortcut: 'key.fixture.book' }) });
  assert.deepEqual(context.state.launch.game.slice(-2), ['--quickPlayMultiplayer', '127.0.0.1:24500']);
  assert.match(fs.readFileSync(path.join(game, 'options.txt'), 'utf8'), /^key_key.fixture.book:key.keyboard.f9$/m);
  await prepare({ prepareClient: undefined });
  assert.equal(context.state.launch.game[1], 'StandTest');
});
