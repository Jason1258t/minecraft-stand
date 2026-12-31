import { randomUUID, createHmac, randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { digest } from './passport.mjs';
import { workerRequest } from './queue-client.mjs';

const label = /^[a-zA-Z0-9_-]{1,48}$/;
const sha = /^[a-f0-9]{64}$/;
const date = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const fields = [
  'key',
  'id',
  'name',
  'dev',
  'ref',
  'nodeId',
  'status',
  'from',
  'to',
  'limit',
  'sort',
  'sources',
  'cursor',
];
const states = ['queued', 'running', 'done', 'cancelled', 'error'];
const verdicts = ['passed', 'failed', 'unsupported', 'unknown'];
const statuses = [...states, ...verdicts];
const validJob = (j) =>
  typeof j.name === 'string' &&
  /^[a-zA-Z0-9._-]{1,128}$/.test(j.name) &&
  typeof j.id === 'string' &&
  label.test(j.id) &&
  validDate(j.createdAt) &&
  states.includes(j.state) &&
  (j.verdict == null || verdicts.includes(j.verdict)) &&
  (!j.binding || (typeof j.binding.nodeId === 'string' && label.test(j.binding.nodeId)));
function check(ok) {
  if (!ok) throw new Error('Проверьте параметры поиска истории');
}
function validDate(value) {
  return (
    typeof value === 'string' &&
    date.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}
function validate(q) {
  check(q && Object.getPrototypeOf(q) === Object.prototype);
  for (const [k, v] of Object.entries(q)) {
    check(fields.includes(k));
    if (k === 'limit') check(Number.isInteger(v) && v >= 1 && v <= 100);
    else if (k === 'sources')
      check(
        Array.isArray(v) &&
          v.length > 0 &&
          v.length <= 8 &&
          new Set(v).size === v.length &&
          v.every((s) => typeof s === 'string' && label.test(s)),
      );
    else {
      check(typeof v === 'string' && v.trim() && v.length <= (k === 'cursor' ? 2048 : 200) && !/[\x00-\x1f]/.test(v));
      if (k === 'ref') check(sha.test(v));
      if (k === 'dev') check(/^\d+(?:\.\d+)*$/.test(v));
      if (k === 'nodeId' || k === 'id') check(label.test(v));
      if (k === 'sort') check(['asc', 'desc'].includes(v));
      if (k === 'status') check(statuses.includes(v));
      if (k === 'from' || k === 'to') check(validDate(v));
    }
  }
  check(!q.from || !q.to || Date.parse(q.from) < Date.parse(q.to));
}
function compare(a, b) {
  return (
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    a.id.localeCompare(b.id) ||
    String(a.source).localeCompare(String(b.source))
  );
}
const order = (q) => (q.sort === 'asc' ? compare : (a, b) => compare(b, a));
const devs = (job) => [...String(job.note ?? '').matchAll(/(?:#|\bdev[ -]+)(\d+(?:\.\d+)*)/gi)].map((m) => m[1]);

// В проекцию не входят ключи, заметки, параметры среды, пути, файлы и события.
export function historyPage(q, offset, records, scope) {
  const rows = [];
  for (const job of records) {
    const { id, name, state, verdict, createdAt, submission, remoteId } = job;
    const ref = job.ref?.sha256,
      nodeId = job.binding?.nodeId ?? scope.nodeId;
    if (!validJob(job) || (!scope.legacy && !sha.test(ref))) {
      scope.reason = 'Повреждены метаданные';
      continue;
    }
    const dev = devs(job);
    if (
      (q.key && q.key !== job.key) ||
      (q.id && q.id !== id && q.id !== remoteId) ||
      (q.name && q.name !== name) ||
      (q.dev && !dev.includes(q.dev)) ||
      (q.ref && q.ref !== ref) ||
      (q.status && q.status !== state && q.status !== verdict) ||
      (q.nodeId && q.nodeId !== nodeId) ||
      (q.from && Date.parse(createdAt) < Date.parse(q.from)) ||
      (q.to && Date.parse(createdAt) >= Date.parse(q.to))
    )
      continue;
    rows.push({
      id,
      name,
      state,
      verdict,
      createdAt,
      dev,
      ref,
      nodeId,
      submission,
      remoteId,
      uncertain: job.uncertain === true,
    });
  }
  rows.sort(order(q));
  return {
    version: 1,
    scope: { ...scope, coverage: scope.reason ? 'partial' : 'complete', observedAt: Date.now() },
    total: rows.length,
    snapshot: createHash('sha256').update(scope.boot).update(JSON.stringify(rows)).digest('hex'),
    jobs: rows.slice(offset, offset + (q.limit ?? 20)),
  };
}

export const unknownHistory = (reason = 'Источник недоступен или не поддерживает историю') => ({
  historyVersion: 1,
  outcome: 'unknown',
  coverage: 'partial',
  reason,
  scopes: [],
  jobs: [],
  total: 0,
  cursor: null,
});

export function createHistory({ jobs, lookup, identity, worker, busy }) {
  const config = worker.history ?? {},
    sources = config.sources ?? {};
  check(Object.getPrototypeOf(sources) === Object.prototype && Object.keys(sources).length <= 7);
  for (const [name, source] of Object.entries(sources)) {
    check(
      label.test(name) &&
        name !== 'pool' &&
        Object.keys(source).length === 1 &&
        path.isAbsolute(source.socket ?? source.legacyGrant),
    );
  }
  const boot = randomUUID(),
    secret = randomBytes(32);
  const sign = (data) => createHmac('sha256', secret).update(data).digest('hex');
  let verified = false;
  // Владелец сверяет эпоху и последнее число с независимым реестром до запуска.
  function ready() {
    verified =
      typeof config.epoch === 'string' &&
      label.test(config.epoch) &&
      config.through === jobs.size &&
      [...jobs.values()].every(
        (j, i) =>
          j.number === i + 1 && typeof j.key === 'string' && j.key.trim() && sha.test(j.ref?.sha256) && validJob(j),
      );
  }
  function local(q, offset, peer) {
    validate(q);
    check(Number.isSafeInteger(offset) && offset >= 0);
    const reason = busy()
      ? 'Постановка в пути или очередь останавливается'
      : !verified
        ? 'Не подтверждена непрерывность архива'
        : null;
    const exact = q.key ? lookup(q.key) : q.id ? jobs.get(q.id) : null;
    let records = q.key || q.id ? (exact ? [exact] : []) : jobs.values();
    if (peer) records = [...records].filter((j) => j.peer === peer);
    return historyPage(q, offset, records, {
      boot,
      epoch: verified ? config.epoch : null,
      identity: { version: identity.version, sha256: identity.sha256 },
      reason: reason ?? (peer ? 'Мост подтверждает только найденные задания отправителя' : null),
      nodeId: worker.slot?.nodeId,
      role: worker.pool ? 'pool' : worker.slot ? 'slot' : 'worker',
      peer: !!peer,
    });
  }
  async function search(input, peer = null) {
    validate(input);
    const { cursor, ...q } = input,
      limit = q.limit ?? 20;
    const names = q.sources ?? ['pool', ...(peer ? [] : Object.keys(sources))];
    const filter = sign(digest([q, names, peer]));
    let previous;
    if (cursor) {
      try {
        const [data, mac, ...rest] = cursor.split('.');
        check(!rest.length && sign(data) === mac);
        previous = JSON.parse(Buffer.from(data, 'base64url'));
        check(previous.filter === filter && previous.until > Date.now());
      } catch {
        return unknownHistory('Курсор устарел или запрос изменён. Начните поиск заново');
      }
    }
    const before = jobs.size;
    const unavailable = (source, reason) => ({
      scope: { source, coverage: 'unknown', reason },
      snapshot: null,
      jobs: [],
      total: 0,
    });
    const pages = await Promise.all(
      names.map(async (name, i) => {
        const offset = previous?.offsets[i] ?? 0;
        try {
          let page;
          if (name === 'pool' && (!peer || worker.pool)) page = local(q, offset, peer);
          else if (!peer && Object.hasOwn(sources, name)) {
            const source = sources[name],
              signal = AbortSignal.timeout(4500);
            if (source.socket)
              page = await workerRequest(source.socket, {
                method: 'POST',
                path: '/history/page',
                body: { q, offset },
                signal,
              });
            else {
              const { legacyHistory } = await import('./adapters/legacy-history.mjs');
              page = await legacyHistory(source.legacyGrant, q, offset, signal);
            }
          } else return unavailable(name, 'Источник не зарегистрирован или недоступен отправителю');
          check(
            page.version === 1 &&
              sha.test(page.snapshot) &&
              typeof page.scope.boot === 'string' &&
              page.scope.boot &&
              Number.isSafeInteger(page.scope.observedAt) &&
              (page.scope.coverage !== 'complete' ||
                (page.scope.epoch && sha.test(page.scope.identity?.sha256) && !page.scope.reason)) &&
              ['complete', 'partial'].includes(page.scope.coverage) &&
              Number.isSafeInteger(page.total) &&
              page.total >= offset &&
              Array.isArray(page.jobs) &&
              page.jobs.every((j) => validJob(j) && Array.isArray(j.dev)) &&
              page.jobs.length === Math.min(limit, page.total - offset),
          );
          // Внешний источник не расширяет набор метаданных даже при более новой версии.
          const allowed =
            'version scope boot epoch identity sha256 role reason observedAt expiresAt coverage peer legacy skipped total snapshot jobs id name state verdict createdAt dev ref nodeId submission remoteId uncertain'.split(
              ' ',
            );
          page = JSON.parse(JSON.stringify(page, allowed));
          return {
            ...page,
            scope: { ...page.scope, source: name, total: page.total },
            jobs: page.jobs.map((j) => ({ ...j, source: name })),
          };
        } catch (error) {
          return unavailable(
            name,
            error.name === 'AbortError'
              ? 'Истекло ожидание истории'
              : 'Источник недоступен, допуск истёк или версия несовместима',
          );
        }
      }),
    );
    for (const [i, page] of pages.entries()) {
      if (page.scope.expiresAt <= Date.now()) pages[i] = unavailable(names[i], 'Допуск истёк');
    }
    if (previous?.until <= Date.now()) return unknownHistory('Курсор устарел. Начните поиск заново');
    const snapshots = pages.map((p) => p.snapshot);
    if (previous && digest(snapshots) !== digest(previous.snapshots))
      return unknownHistory('Состав результатов изменился. Начните поиск заново');
    const scopes = pages.map((p) => p.scope);
    // За время обхода других источников локальная очередь могла принять запрос.
    const current = scopes.find((s) => s.source === 'pool');
    if (current?.coverage === 'complete' && (busy() || before !== jobs.size)) {
      current.coverage = 'partial';
      current.reason = 'Идёт постановка или изменился состав очереди';
    }
    const coverage = scopes.every((s) => s.coverage === 'complete') ? 'complete' : 'partial';
    const total = pages.reduce((n, p) => n + p.total, 0);
    const rows = pages
      .flatMap((p) => p.jobs)
      .sort(order(q))
      .slice(0, limit);
    const offsets = previous?.offsets ?? names.map(() => 0);
    for (const row of rows) offsets[names.indexOf(row.source)]++;
    let next = null;
    if (offsets.reduce((n, v) => n + v, 0) < total) {
      const data = Buffer.from(
        JSON.stringify({ filter, offsets, snapshots, until: previous?.until ?? Date.now() + 300000 }),
      ).toString('base64url');
      next = data + '.' + sign(data);
    }
    return {
      historyVersion: 1,
      outcome: total ? 'found' : coverage === 'complete' ? 'not_found_verified' : 'unknown',
      coverage,
      scopes,
      from: q.from ?? null,
      to: q.to ?? null,
      total,
      conflict: !!(q.key || q.id) && total > 1,
      jobs: rows,
      cursor: next,
    };
  }
  return { ready, search, local };
}
