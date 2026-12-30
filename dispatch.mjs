import { randomUUID } from 'node:crypto';

// Решение о выдаче, резерв и выбор следующего задания выполняются внутри serial очереди.
export function orderedQueue(jobs, control) {
  return [...jobs.values()]
    .filter((job) => job.state === 'queued')
    .sort(
      (a, b) =>
        Number(b.id === control.lease?.job) - Number(a.id === control.lease?.job) ||
        (control.priority[b.id] ?? 0) - (control.priority[a.id] ?? 0) ||
        a.number - b.number,
    );
}

export function nextJob(jobs, control) {
  if (control.paused) return null;
  const waiting = orderedQueue(jobs, control);
  if (!control.lease) return waiting[0];
  const lease = control.lease;
  if (lease.closing || Date.now() >= lease.until) return null;
  return waiting.find((job) => job.id === lease.job);
}

export function changeControl(current, jobs, command) {
  const { revision, action, actor, id } = command;
  if (revision !== current.revision) throw new Error('Состояние уже изменилось');
  if (typeof actor !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(actor)) throw new Error('Нужен оператор');
  const next = structuredClone(current);
  next.revision++;
  const job = jobs.get(id);
  const now = Date.now();
  if (action === 'pause' || action === 'resume') {
    next.paused = action === 'pause';
  } else if (action === 'pauseNode' || action === 'resumeNode') {
    next.nodes ??= {};
    next.nodes[command.nodeId] = action === 'pauseNode';
    next.lastNodeChange = { actor, nodeId: command.nodeId, action, at: now };
  } else if (action === 'priority') {
    if (job?.state !== 'queued' || ![-1, 0, 1].includes(command.priority))
      throw new Error('Нужны ожидающее задание и приоритет');
    next.priority[id] = command.priority;
  } else if (action === 'reserve') {
    if (
      next.lease ||
      !['queued', 'running'].includes(job?.state) ||
      [...jobs.values()].some((other) => other.id !== id && other.state === 'running')
    )
      throw new Error('Слот недоступен');
    if (!Number.isInteger(command.minutes) || command.minutes < 1 || command.minutes > 240)
      throw new Error('Срок от 1 до 240 минут');
    if (typeof command.client !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(command.client))
      throw new Error('Нужен клиент');
    next.lease = {
      id: randomUUID(),
      job: id,
      actor,
      client: command.client,
      ref: job.ref.sha256,
      since: now,
      until: now + 60000 * command.minutes,
    };
  } else {
    const lease = next.lease;
    if (!lease || command.lease !== lease.id || lease.actor !== actor)
      throw new Error('Окно принадлежит другому оператору или закрыто');
    if (action === 'release') lease.closing = true;
    else {
      if (lease.closing || now >= lease.until || jobs.get(lease.job)?.state !== 'running')
        throw new Error('Окно недоступно');
      if (action === 'open') lease.openedAt ??= now;
      else if (!lease.openedAt) throw new Error('Ожидается подтверждение открытия');
      else if (action === 'connect') {
        if (lease.lastAttempt && !lease.rejoin) throw new Error('Нужно подтвердить повторный вход');
        lease.firstAttempt ??= now;
        lease.lastAttempt = now;
        lease.rejoin = false;
      } else if (action === 'rejoin') lease.rejoin = true;
      else if (action === 'checkpoint') lease.checkpoint = now;
      else throw new Error('Неизвестная операция окна');
    }
  }
  return next;
}
