import fs from 'node:fs/promises';
import { order, reason, fresh } from './slot.mjs';
import { orderedQueue } from './dispatch.mjs';
import { requestTarget, checkTarget, uploadBridge } from './transport.mjs';
import { bridgeRequestBytes, bridgeToken } from './bridge-client.mjs';
import { slotSSH } from './slot-ssh.mjs';
import { jobClosure } from './bundle.mjs';

const final = new Set(['done', 'cancelled', 'error']);
const timeout = () => AbortSignal.timeout(4500);

export function createPool({ nodes, jobs, identity, dispatcher, store, control, serial, persist, notify, stopping }) {
  if (!Array.isArray(nodes) || !nodes.length || new Set(nodes.map((n) => n.nodeId)).size !== nodes.length)
    throw new Error('Проверьте реестр пула');
  for (const n of nodes) {
    if (
      !order.includes(n.nodeId) ||
      (n.target && (checkTarget(n.target).kind !== 'bridge' || n.target.token || !n.slotId))
    )
      throw new Error('Нужны имя узла, идентификатор слота и защищённый мост с tokenFile');
  }
  const enabled = nodes.filter((n) => n.target);
  if (
    new Set(enabled.map((n) => n.slotId)).size !== enabled.length ||
    new Set(enabled.map((n) => n.target.socket)).size !== enabled.length
  )
    throw new Error('Каждому узлу нужен отдельный слот и сокет');
  const registry = order.map((id) => nodes.find((n) => n.nodeId === id) ?? { nodeId: id });
  const stopUploads = new AbortController();
  const slots = new Map(),
    preparing = new Map(),
    operations = new Set();
  const running = () => [...jobs.values()].filter((j) => j.state === 'running');
  const current = (id) => running().find((j) => j.binding.nodeId === id);
  const call = (node, path, body) =>
    node.target.ssh
      ? slotSSH(node.target, { path, method: body ? 'POST' : 'GET', body }, timeout())
      : requestTarget(node.target, { path, method: body ? 'POST' : 'GET', body }, { signal: timeout() });
  const matches = (a, b) => a?.nodeId === b.nodeId && a?.slotId === b.slotId;
  const owner = (job) => {
    const node = registry.find((n) => matches(n, job.binding));
    if (!node?.target) throw new Error('Закреплённый слот отключён');
    return node;
  };
  const block = (n, need) => {
    if (!n.target) return 'Отключён';
    if (control().paused || control().nodes?.[n.nodeId]) return 'Пауза выдачи';
    if (current(n.nodeId)) return 'Слот занят';
    if (preparing.has(n.nodeId)) return 'Доставка входов';
    return reason(slots.get(n.nodeId), need);
  };
  function snapshot() {
    return {
      version: 1,
      dispatcher,
      revision: control().revision,
      paused: control().paused,
      nodes: registry.map((n) => {
        const slot = slots.get(n.nodeId);
        const info = {};
        for (const key of [
          'platform',
          'arch',
          'observedAt',
          'freeMiB',
          'cpu',
          'freeDiskMiB',
          'memoryMiB',
          'capabilities',
          'profiles',
          'java',
          'limitMiB',
          'vmPeakMiB',
          'cpuQuota',
          'reserveMiB',
          'diskReserveMiB',
          'maxCPU',
          'limits',
          'retentionDays',
        ])
          if (slot) info[key] = slot[key];
        const job = current(n.nodeId);
        return {
          ...info,
          nodeId: n.nodeId,
          configured: Boolean(n.target),
          paused: Boolean(control().nodes?.[n.nodeId]),
          current: job?.id ?? null,
          reason: job?.uncertain ? 'Исход неизвестен' : block(n),
          online: Boolean(slot && fresh(slot.observedAt)),
        };
      }),
    };
  }
  const save = async (job, patch) => {
    await persist({ ...job, ...patch });
    Object.assign(job, patch);
    notify();
  };
  async function observe(job, answer) {
    const remote = answer.job;
    if (
      remote?.id !== job.id ||
      remote.ref?.sha256 !== job.ref.sha256 ||
      remote.worker?.sha256 !== job.worker.sha256 ||
      remote.binding?.identity?.sha256 !== job.binding.identity.sha256 ||
      remote.binding?.ref !== job.ref.sha256 ||
      !matches(remote.binding, job.binding) ||
      !['queued', 'running', ...final].includes(remote.state)
    )
      throw new Error('Нет подтверждения привязки');
    await serial(async () => {
      if (job.state !== 'running') return;
      const { seq, events, stage, runId, finishedAt, verdict, code, error, signal } = remote;
      const patch = {
        uncertain: false,
        seq,
        events,
        stage,
        runId,
        waiting: remote.waiting ?? null,
        worlds: remote.worlds ?? [],
      };
      if (final.has(remote.state))
        Object.assign(patch, { state: remote.state, finishedAt, verdict, code, error, signal });
      if (
        job.uncertain ||
        job.waiting !== patch.waiting ||
        seq !== job.seq ||
        final.has(remote.state) ||
        runId !== job.runId
      )
        await save(job, patch);
    });
  }
  async function unknown(job) {
    await serial(async () => {
      if (job.state === 'running' && !job.uncertain) await save(job, { uncertain: true });
    });
  }
  async function probe(node) {
    const slot = await call(node, '/slot');
    if (
      !matches(slot, node) ||
      slot.identity?.sha256 !== identity.sha256 ||
      slot.identity.version !== identity.version ||
      !fresh(slot.observedAt)
    )
      throw new Error('Изменился слот');
    slots.set(node.nodeId, slot);
  }
  async function prepare(node, job) {
    const spec = await store.json(job.ref);
    const closure = [job.ref, ...(await jobClosure(spec, store, { remoteWorld: true }))];
    const signal = AbortSignal.any([stopUploads.signal, AbortSignal.timeout(600000)]);
    if (node.target.ssh) {
      for (const ref of closure) {
        signal.throwIfAborted();
        const path = '/blobs/' + ref.sha256;
        const state = await call(node, path);
        if (state.present && (ref.size === undefined || state.size === ref.size)) continue;
        const size = ref.size ?? (await fs.stat(store.file(ref))).size;
        const uploaded = await slotSSH(node.target, { method: 'PUT', path, size }, signal, store.file(ref));
        if (uploaded.sha256 !== ref.sha256 || uploaded.size !== size) throw new Error('Слот не подтвердил вход');
      }
    } else await uploadBridge(node.target, store, closure, { signal });
    await probe(node);
    // Между проверкой и фиксацией не может вклиниться пауза, отмена или другая выдача.
    const binding = await serial(async () => {
      if (
        stopping() ||
        job.state !== 'queued' ||
        control().paused ||
        control().nodes?.[node.nodeId] ||
        control().lease ||
        current(node.nodeId) ||
        reason(slots.get(node.nodeId), job.need)
      )
        return null;
      const binding = { nodeId: node.nodeId, slotId: node.slotId, ref: job.ref.sha256, identity, dispatcher };
      await save(job, {
        state: 'running',
        startedAt: new Date().toISOString(),
        binding,
        waiting: null,
        uncertain: true,
      });
      return binding;
    });
    if (!binding) return;
    // Единственный POST. Даже при потере ответа или перезапуске дальше разрешена только сверка.
    const result = await call(node, '/jobs', {
      id: job.id,
      key: job.id,
      ref: job.ref,
      binding,
      note: job.note,
      by: job.by,
    });
    if (result.declined) {
      await serial(() =>
        save(job, {
          state: 'error',
          uncertain: false,
          finishedAt: new Date().toISOString(),
          verdict: 'failed',
          error: result.declined,
        }),
      );
      return;
    }
    await observe(job, result);
  }
  function background(task) {
    operations.add(task);
    task.catch((e) => process.stderr.write('Ошибка пула: ' + e.message + '\n')).finally(() => operations.delete(task));
  }
  function schedule() {
    if (stopping()) return;
    for (const job of orderedQueue(jobs, control())) {
      if ([...preparing.values()].includes(job.id)) continue;
      const node = registry.find((n) => !block(n, job.need));
      if (!node) {
        job.waiting = registry.map((n) => n.nodeId + ' — ' + block(n, job.need)).join(' · ');
        continue;
      }
      preparing.set(node.nodeId, job.id);
      job.waiting = 'Доставка входов — ' + node.nodeId;
      background(
        prepare(node, job)
          .catch(async () => {
            slots.delete(node.nodeId);
            if (job.binding) await unknown(job);
            else job.waiting = 'Не удалось доставить входы';
          })
          .finally(() => preparing.delete(node.nodeId)),
      );
    }
  }
  let timer, cycle;
  async function tick() {
    await Promise.all(
      registry
        .filter((n) => n.target)
        .map(async (node) => {
          // Доставка большого CAS не должна останавливать измерения CPU и свежесть слота.
          const job = preparing.has(node.nodeId) ? null : current(node.nodeId);
          try {
            await probe(node);
            if (job) {
              owner(job);
              const url = '/jobs/' + job.id;
              const result = await call(node, url);
              if (!matches(result.job?.binding, job.binding) || result.job?.ref?.sha256 !== job.ref.sha256)
                throw new Error();
              if (job.cancelRequested && !result.job.cancelRequested && !final.has(result.job.state))
                await call(node, url + '/cancel', {});
              await observe(job, result);
            }
          } catch {
            slots.delete(node.nodeId);
            if (job) await unknown(job);
          }
        }),
    );
    await serial(schedule);
  }
  function kick() {
    if (cycle || stopping()) return;
    clearTimeout(timer);
    cycle = tick()
      .catch((e) => process.stderr.write('Сверка пула: ' + e.message + '\n'))
      .finally(() => {
        cycle = null;
        if (!stopping()) timer = setTimeout(kick, 1500);
      });
  }
  async function read(job, path, bytes = false) {
    const node = owner(job);
    const slot = await call(node, '/slot');
    if (!matches(slot, job.binding) || slot.identity?.sha256 !== job.worker.sha256) throw new Error('Слот изменился');
    if (!bytes) return call(node, path);
    if (node.target.ssh) return slotSSH(node.target, { path, method: 'GET', bytes: true }, AbortSignal.timeout(60000));
    return bridgeRequestBytes(node.target.socket, {
      path: '/bridge' + path,
      token: await bridgeToken(node.target),
      signal: AbortSignal.timeout(60000),
    });
  }
  return {
    kick,
    snapshot,
    running,
    read,
    async close() {
      clearTimeout(timer);
      stopUploads.abort();
      await cycle;
      await Promise.allSettled([...operations]);
    },
  };
}
