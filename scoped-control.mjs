/** Закрытый контроллер одного слота. Владельца устанавливает транспорт, действия — профиль хоста. */
import fs from 'node:fs';
import path from 'node:path';
import { ChildProcess } from 'node:child_process';
import { digest } from './passport.mjs';
import { processIdentity, processAlive } from './process-identity.mjs';

const token = (value) => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(value);
function requireAccess(ok) {
  if (!ok) throw new Error('Нет действующего допуска к этому запуску');
}

// В API нет ни PID, ни выбора сигнала. Сохраняется ссылка на ChildProcess родителя.
export function ownedJvm(child) {
  requireAccess(child instanceof ChildProcess && child.spawnfile && path.basename(child.spawnfile) === 'java');
  const identity = processIdentity(child.pid);
  requireAccess(identity && !identity.zombie);
  function matchesProcess() {
    if (process.platform !== 'linux') return true;
    const base = '/proc/' + identity.pid;
    try {
      const status = fs.readFileSync(base + '/status', 'utf8');
      return (
        path.isAbsolute(child.spawnfile) &&
        fs.realpathSync(base + '/exe') === fs.realpathSync(child.spawnfile) &&
        Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]) === process.pid &&
        fs.statSync(base).uid === process.getuid()
      );
    } catch {
      return false;
    }
  }
  requireAccess(matchesProcess());
  function current() {
    return (
      child.pid === identity.pid &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.killed &&
      matchesProcess() &&
      processAlive(identity)
    );
  }
  return Object.freeze({
    identity: Object.freeze(identity),
    current,
    interruptOnce(deadline) {
      requireAccess(current() && Number.isFinite(deadline) && performance.now() < deadline);
      requireAccess(child.kill('SIGKILL'));
    },
    interrupted() {
      return child.signalCode === 'SIGKILL' && child.exitCode === null && !processAlive(identity);
    },
  });
}

function append(file, value, exclusive = false) {
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW |
      (exclusive ? fs.constants.O_EXCL : fs.constants.O_APPEND),
    0o600,
  );
  try {
    fs.writeFileSync(fd, JSON.stringify(value) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function identify(grant, actor) {
  requireAccess(
    token(grant.actor) &&
      actor === grant.actor &&
      token(grant.run) &&
      token(grant.permit) &&
      token(grant.lease) &&
      Number.isSafeInteger(grant.generation) &&
      grant.generation > 0 &&
      /^[a-f0-9]{64}$/.test(grant.ref),
  );
  return digest({
    actor,
    run: grant.run,
    lease: grant.lease,
    generation: grant.generation,
    ref: grant.ref,
    permit: grant.permit,
  });
}

// После потери процесса хоста разрешена только сверка. Незакрытая запись не становится разрешением повтора.
export function controlReceipt(root, grant, actor, seq) {
  const key = identify(grant, actor);
  requireAccess(Number.isSafeInteger(seq) && seq > 0);
  const read = (suffix) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, key + '-' + seq + '.' + suffix), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  };
  return read('result') ?? { run: grant.run, seq, state: read('intent') ? 'unknown' : 'absent' };
}

export function openControl({ root, grant: input, profile, host, preflight = false }) {
  if (
    !profile ||
    !host ||
    typeof host.currentLease !== 'function' ||
    typeof host.stop !== 'function' ||
    typeof host.owned !== 'function' ||
    !profile.supported(host)
  )
    throw new Error('unsupported: нет выделенного исполнителя');
  const grant = structuredClone(input);
  const key = identify(grant, grant.actor);
  const stat = fs.lstatSync(root);
  requireAccess(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  const lock = path.join(root, 'slot.lock');
  const journal = path.join(root, 'actions.jsonl');
  const now = Date.now();
  requireAccess(Number.isSafeInteger(grant.until) && grant.until > now && grant.until - now <= 14400000);
  const deadline = performance.now() + grant.until - now;
  const audit = (event, extra = {}) =>
    append(journal, { time: Date.now(), key, actor: grant.actor, run: grant.run, event, ...extra });
  let closed = false,
    busy = false,
    next = 1,
    closing,
    watch;
  const active = () => {
    const lease = host.currentLease();
    requireAccess(
      !closed &&
        Date.now() < grant.until &&
        performance.now() < deadline &&
        lease?.id === grant.lease &&
        lease.actor === grant.actor &&
        lease.since === grant.generation &&
        lease.openedAt >= lease.since &&
        lease.ref === grant.ref &&
        lease.job === grant.run &&
        lease.openedAt > 0 &&
        lease.openedAt <= Date.now() &&
        lease.until >= grant.until &&
        !lease.closing &&
        host.owned() === true,
    );
  };
  active();
  profile.validate(grant, host);
  requireAccess(!fs.existsSync(path.join(root, 'control.sock')));
  if (preflight) {
    requireAccess(
      !fs.existsSync(lock) &&
        !fs.existsSync(path.join(root, 'permit-' + digest(grant.permit))) &&
        !fs.existsSync(path.join(root, 'run-' + digest(grant.run))),
    );
    return { version: 1, kind: grant.kind, run: grant.run, supported: true };
  }
  append(lock, { key }, true);
  try {
    const used = path.join(root, 'run-' + digest(grant.run));
    requireAccess(!fs.existsSync(used));
    append(path.join(root, 'permit-' + digest(grant.permit)), { key }, true);
    append(used, { key }, true);
    audit('open');
  } catch (error) {
    fs.unlinkSync(lock);
    throw error;
  }

  function close() {
    if (closing) return closing;
    closed = true;
    clearInterval(watch);
    closing = (async () => {
      // Не оставлять доступ открытым при ошибке записи журнала.
      try {
        audit('stopping');
      } finally {
        requireAccess((await host.stop()) === true);
      }
      audit('closed');
      requireAccess(JSON.parse(fs.readFileSync(lock, 'utf8')).key === key);
      fs.unlinkSync(lock);
      return true;
    })();
    return closing;
  }

  watch = setInterval(() => {
    try {
      active();
      profile.watch?.(host);
    } catch {
      void close().catch(() => {});
    }
  }, 250);
  watch.unref();

  async function request(actor, command) {
    const seq = command?.seq;
    const valid = token(command?.action) && Number.isSafeInteger(seq) && seq > 0;
    try {
      requireAccess(
        valid &&
          actor === grant.actor &&
          command.run === grant.run &&
          command.lease === grant.lease &&
          command.generation === grant.generation &&
          Object.keys(command).every((k) => ['run', 'lease', 'generation', 'seq', 'action', 'input'].includes(k)),
      );
      if (command.action === 'status') {
        requireAccess(command.input === undefined);
        const receipt = controlReceipt(root, grant, actor, seq);
        if (receipt.value?.png) active();
        audit('status', { seq });
        return receipt;
      }
      requireAccess(!busy && !closed && seq === next);
      active();
      if (command.action !== 'stop') profile.check(command, host);
      else requireAccess(command.input === undefined);
    } catch (error) {
      audit('denied', {
        seq: valid ? seq : null,
        action: valid ? command.action : null,
        subject: token(actor) ? actor : null,
      });
      throw error;
    }
    const op = structuredClone(command);
    const base = path.join(root, key + '-' + seq);
    const intent = { key, run: grant.run, seq, action: op.action, hash: digest(op), time: Date.now() };
    busy = true;
    try {
      append(base + '.intent', intent, true);
      next++;
      audit('intent', intent);
      active();
      const witness = (evidence) => append(base + '.proof', { ...intent, evidence }, true);
      const value = op.action === 'stop' ? await close() : await profile.perform(op, host, active, witness);
      if (op.action !== 'stop') active();
      const receipt = { ...intent, state: 'done', completed: Date.now(), value };
      append(base + '.result', receipt, true);
      audit('done', { seq, sha256: digest(receipt) });
      return receipt;
    } catch (error) {
      try {
        audit('unknown', { seq });
      } finally {
        await close();
      }
      throw error;
    } finally {
      busy = false;
    }
  }
  return { request, close };
}
