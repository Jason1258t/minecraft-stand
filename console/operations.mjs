import { readBounded } from '../artifact-v1.mjs';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { workerRequest, workerRequestBytes } from '../queue-client.mjs';
import { QUEUE_ID } from '../queue.mjs';
import { ArtifactStore } from '../store.mjs';
import { jobClosure } from '../bundle.mjs';
import { checkJob } from '../job.mjs';
import { digest } from '../passport.mjs';

export function requireThat(condition, message = 'Недопустимый запрос', status = 422) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[0-9a-f]{64}$/;
export function clean(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) =>
      /password|passwd|secret|bearer|authorization|access.?token|api.?key|rcon[. ]|token\s*[=:]|private.key|cookie:|sessionid|ssh-(rsa|ed25519)|парол|токен/i.test(
        line,
      )
        ? '[скрыто]'
        : line
            .replace(/[\x00-\x1f\x7f]/g, ' ')
            .replace(/(?:\/home|\/Users|\/root|\/private|\/var|\/tmp)\/\S+/g, '[путь]'),
    )
    .join('\n');
}
function summary(job) {
  const {
    id,
    number,
    name,
    state,
    createdAt,
    startedAt,
    finishedAt,
    cancelRequested,
    verdict,
    runId,
    retryOf,
    seq,
    stage,
  } = job;
  return {
    id,
    number,
    name: clean(name),
    nodeId: job.binding?.nodeId,
    waiting: job.uncertain
      ? 'Исход неизвестен. Идёт сверка на закреплённом узле'
      : !job.finishedAt
        ? clean(job.waiting)
        : null,
    state,
    createdAt,
    startedAt,
    finishedAt,
    cancelRequested,
    verdict,
    runId,
    retryOf,
    seq,
    stage,
    ref: job.ref.sha256,
    worker: job.worker?.version,
    by: clean(job.by),
    dev: /#(\d+)/.exec(job.note)?.[1],
    steps: (job.steps ?? []).map(({ id, kind }) => ({ id, kind })),
  };
}

function inputs(spec) {
  const { minecraft, loader, java } = spec.environment;
  return {
    candidate: spec.candidate.sha256,
    pack: spec.basePack.sha256,
    runner: spec.runner,
    versions: [minecraft, loader, java].map((component) => clean(component.version)),
    memoryMiB: spec.resources.memoryMiB,
    seconds: spec.limits.totalSeconds,
    steps: spec.steps.map(({ id, kind, after, world, timeoutSeconds }) => ({
      id,
      kind,
      after,
      parent: world?.input?.sha256 ?? world?.fromStep,
      timeoutSeconds,
    })),
  };
}
function sampleCPU() {
  let total = 0,
    idle = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return { total, idle };
}

const allowedFile = /^[a-zA-Z0-9_-]+\/(?:logs\/latest|stdout|stderr)\.log$/;
export function operations(config) {
  const { socket } = config;
  const call = (path, body) => workerRequest(socket, { path, method: body ? 'POST' : 'GET', body, timeoutSeconds: 5 });
  const get = async (id) => {
    requireThat(typeof id === 'string' && QUEUE_ID.test(id));
    return (await call('/jobs/' + id)).job;
  };
  const health = async () => {
    const info = await call('/health');
    requireThat(info.ready && !info.stopping && info.protocolVersion === 1, 'Исполнитель недоступен', 503);
    return info;
  };
  let previous = sampleCPU();
  const cpu = [];
  const profileFor = (ref) => config.profiles.find((profile) => profile.ref === ref);
  async function overview(before) {
    requireThat(!before || /^[0-9]{1,14}$/.test(before));
    const info = await health();
    const [page, control, disk] = await Promise.all([
      call(before ? '/jobs?before=' + before : '/jobs'),
      info.dispatchVersion === 1 ? call('/control') : null,
      fs.statfs(info.root),
    ]);
    const current = sampleCPU();
    if (current.total > previous.total) {
      cpu.push(Math.round(100 * (1 - (current.idle - previous.idle) / (current.total - previous.total))));
      if (cpu.length > 36) cpu.shift();
      previous = current;
    }
    const jobs = page.jobs.map(summary);
    for (const id of [info.current, ...(info.pool?.nodes ?? []).map((n) => n.current)])
      if (id && !jobs.some((j) => j.id === id)) jobs.push(summary(await get(id)));
    for (const job of jobs) job.profile = profileFor(job.ref)?.name;
    return {
      jobs,
      current: info.current,
      pool: info.pool,
      nextBefore: page.nextBefore,
      control,
      identity: info.identity,
      host: config.name,
      observedAt: Date.now(),
      cpu,
      memory: { free: os.freemem(), total: os.totalmem() },
      disk: { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize },
      profiles: config.profiles.map(({ name, ref, window }) => ({
        name,
        ref,
        window: window ? { client: window.client, port: window.port } : null,
      })),
    };
  }
  async function catalog(id) {
    const { report } = await call('/reports/' + id);
    requireThat(report.id === id && report.jobId === id, 'Не совпадает квитанция', 409);
    return report.files;
  }
  async function read(id, file) {
    requireThat(
      file && file.size > 0 && file.size <= 32 * 1024 ** 2 && hashPattern.test(file.sha256),
      'Файл недоступен',
      404,
    );
    const bytes = await workerRequestBytes(socket, {
      path: `/reports/${id}/content?file=${encodeURIComponent(file.name)}`,
    });
    requireThat(file.size === bytes.length && sha(bytes) === file.sha256, 'Контрольная сумма файла изменилась', 409);
    return bytes;
  }
  async function detail(id) {
    const job = await get(id);
    const info = await health();
    const store = new ArtifactStore(info.storeRoot);
    const spec = await store.json(job.ref).catch(() => null);
    const result = {
      ...summary(job),
      ...(spec ? inputs(spec) : {}),
      error: clean(job.error),
      profile: profileFor(job.ref.sha256)?.name,
      events: (job.events ?? []).map(({ seq, time, step, stage, verdict }) => ({ seq, time, step, stage, verdict })),
      files: [],
      checks: [],
      worlds: [],
    };
    if (!job.finishedAt) return result;
    if (info.dispatchVersion === 1) {
      result.files = (await call('/jobs/' + id + '/artifacts').catch(() => ({ files: [] }))).files.map((file) => ({
        ...file,
        frame: true,
      }));
    }
    const files = await catalog(id).catch(() => null);
    let bytes;
    if (files) {
      result.files.push(
        ...files
          .filter((f) => allowedFile.test(f.name) && f.size > 0 && f.size <= 32 * 1024 ** 2)
          .map((f) => ({ ...f, id: digest([id, f.name, f.sha256]) })),
      );
      const receipt = files.find((f) => f.name === 'result.json');
      if (!receipt) return { ...result, missingReceipt: true };
      bytes = await read(id, receipt);
    } else {
      // При заполнении каталога у worker остаётся собственная квитанция и манифесты CAS.
      if (!job.resultFile || !job.runId) return { ...result, missingReport: true };
      bytes = await readBounded(
        info.root,
        'jobs/' + id + '/results/' + job.runId + '/result.json',
        32 * 1024 ** 2,
      ).catch(() => null);
      if (!bytes) return { ...result, missingReport: true };
      result.direct = true;
    }
    const run = JSON.parse(bytes);
    requireThat(run.runId === job.runId && run.job.sha256 === job.ref.sha256, 'Несовпадение ID результата', 409);
    result.receipt = { sha256: sha(bytes), verdict: run.verdict, passport: run.inputs.sha256 };
    for (const { step, result: outcome, outputs } of run.steps) {
      result.checks.push({
        step,
        process: outcome.process.status,
        duration: outcome.timing?.durationMs,
        error: clean(outcome.error),
        checks: outcome.checks.map((check) => ({ name: clean(check.name), status: check.status })),
      });
      if (result.direct && outputs?.logs) {
        const logs = await store.tree(outputs.logs).catch(() => null);
        const latest = logs?.files.find(
          (file) => file.path === 'latest.log' && file.size > 0 && file.size <= 32 * 1024 ** 2,
        );
        if (latest && job.steps.some((s) => s.id === step)) {
          const name = step + '/logs/latest.log';
          result.files.push({
            name,
            sha256: latest.sha256,
            size: latest.size,
            blob: true,
            id: digest([id, name, latest.sha256]),
          });
        }
      }
      if (outputs?.world) {
        const manifest = await store.tree(outputs.world).catch(() => null);
        result.worlds.push({
          step,
          sha256: outputs.world.sha256,
          size: manifest?.files.reduce((sum, f) => sum + f.size, 0),
        });
      }
    }
    return result;
  }
  async function file(id, opaque) {
    requireThat(QUEUE_ID.test(id) && hashPattern.test(opaque));
    if ((await health()).dispatchVersion === 1) {
      const route = '/jobs/' + id + '/artifacts';
      const listed = await call(route).catch(() => ({ files: [] }));
      const frame = listed.files.find((f) => f.id === opaque);
      if (frame) {
        const data = await workerRequestBytes(socket, { path: route + '/' + opaque });
        requireThat(data.length === frame.size && sha(data) === frame.sha256, 'Кадр изменился', 409);
        return { data, name: frame.name, type: 'image/png', checksum: frame.sha256 };
      }
    }
    const job = await detail(id);
    const files = job.files;
    const matches = files.filter((f) => allowedFile.test(f.name) && digest([id, f.name, f.sha256]) === opaque);
    requireThat(matches.length === 1, 'Нет такого файла', 404);
    const selected = matches[0];
    const bytes = selected.blob
      ? await new ArtifactStore((await health()).storeRoot).read(selected)
      : await read(id, selected);
    const data = Buffer.from(clean(bytes.toString()));
    return { data, name: selected.name.split('/').pop(), type: 'text/plain; charset=utf-8', checksum: sha(data) };
  }
  async function log(id, query) {
    const job = await get(id);
    const step = query.get('step'),
      stream = query.get('stream');
    requireThat(
      job.steps.some((item) => item.id === step) && ['latest', 'stdout', 'stderr', 'events'].includes(stream),
    );
    if (job.uncertain) return { available: false, seq: job.seq, lines: [], cursor: null };
    const view = await call(`/jobs/${id}/log?` + new URLSearchParams({ step, stream, tail: '250' }));
    const lines = view.lines.map(clean);
    const cursor = digest([job.runId ?? id, step, stream, lines]);
    return { available: view.available, seq: job.seq, cursor, lines: query.get('cursor') === cursor ? null : lines };
  }
  async function validate(ref) {
    const profile = profileFor(ref);
    requireThat(
      profile && hashPattern.test(ref) && profile.stand === true,
      'Разрешены только закреплённые профили стенда',
      403,
    );
    const info = await health();
    const store = new ArtifactStore(info.storeRoot);
    const spec = checkJob(await store.json({ sha256: ref }));
    requireThat(
      spec.runner.sha256 === info.identity.sha256 && spec.runner.version === info.identity.version,
      'Версия runner изменилась',
      409,
    );
    if (profile.window?.port !== undefined) {
      const step = spec.steps[0];
      const properties = step.server?.properties;
      requireThat(
        spec.steps.length === 1 &&
          step.backend === 'minecraft-server' &&
          Number.isInteger(profile.window.port) &&
          profile.window.port >= 1024 &&
          profile.window.port <= 65535 &&
          properties?.['server-ip'] === '127.0.0.1' &&
          Number(properties['server-port']) === profile.window.port &&
          step.artifacts.includes('world'),
        'Окно требует закреплённого локального порта и сохранения мира',
        403,
      );
    }
    await jobClosure(spec, store, { remoteWorld: true });
    return { name: profile.name, ref, ...inputs(spec) };
  }
  async function mutate(command, actor, key, owns) {
    const { action, id } = command;
    const admin = actor.role === 'admin';
    requireThat(admin || actor.role === 'operator', 'Нужна роль оператора', 403);
    const by = actor.name;
    if (action === 'submit') {
      await validate(command.ref);
      const answer = await call('/jobs', { key, ref: { sha256: command.ref }, by });
      return summary(answer.job);
    }
    if (['cancel', 'retry', 'priority', 'reserve'].includes(action)) {
      const job = await get(id);
      requireThat(admin || owns(id), 'Чужое задание', 403);
      if (action === 'retry') {
        requireThat(
          job.state === 'error' || job.state === 'cancelled' || (job.state === 'done' && job.verdict === 'failed'),
          'Повтор недоступен',
          409,
        );
        await validate(job.ref.sha256);
        return summary((await call('/jobs/' + id + '/retry', { key, by })).job);
      }
      if (action === 'cancel') return summary((await call('/jobs/' + id + '/cancel', {})).job);
    }
    const info = await health();
    requireThat(info.dispatchVersion === 1, 'Операция не поддерживается этой версией worker', 409);
    if (action === 'retention') {
      requireThat(admin, 'Нужна роль администратора', 403);
      return call('/retention', {
        days: config.retentionDays ?? 30,
        before: command.before ?? Date.now(),
        confirm: command.confirm,
      });
    }
    const { lease } = await call('/control');
    if (['pause', 'resume', 'priority', 'pauseNode', 'resumeNode'].includes(action))
      requireThat(admin, 'Нужна роль администратора', 403);
    if (action === 'reserve') {
      const job = await get(id);
      const profile = profileFor(job.ref.sha256);
      requireThat(profile?.window && profile.stand === true, 'Профиль не разрешает игровые окна', 403);
      await validate(profile.ref);
      if (profile.window.port !== undefined)
        requireThat(command.client === profile.window.client, 'Клиент не согласован', 403);
    }
    const operator = admin && action === 'release' ? lease?.actor : by;
    return call('/control', { ...command, actor: operator });
  }
  async function reconcile(key) {
    const info = await health();
    const job =
      info.dispatchVersion === 1
        ? (await call('/lookup', { key })).job
        : (await call('/jobs')).jobs.find((j) => j.key === key);
    return job ? summary(job) : null;
  }
  async function archive(id, worldHash) {
    const job = await detail(id);
    requireThat(job.receipt, 'Нет квитанции результата', 409);
    const world = worldHash && job.worlds.find((entry) => entry.sha256 === worldHash);
    requireThat(!worldHash || world?.size > 0, 'Нет доступного мира', 404);
    const info = await health();
    return { job, store: new ArtifactStore(info.storeRoot), file, world: world ? { sha256: world.sha256 } : null };
  }
  return { overview, detail, validate, log, file, mutate, reconcile, archive, call };
}
