/** Вход локального исполнителя в единственном дочернем процессе очереди. */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ArtifactStore } from './store.mjs';
import { processAlive } from './process-identity.mjs';

function check(value) {
  if (!value) throw new Error('Нет действующего окна назначенного клиента');
}
function read(file) {
  check(fs.realpathSync(file) === file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    check(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o022) && st.size <= 4194304);
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

export async function runClientOwner({ root, id, ref, actor, client, run, timeoutMs = 120000 }) {
  check(
    path.isAbsolute(root) &&
      /^stand-[0-9a-f-]{36}$/.test(id) &&
      /^[a-f0-9]{64}$/.test(ref) &&
      Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= 120000,
  );
  const dir = path.join(root, 'jobs', id),
    abort = new AbortController(),
    { signal } = abort;
  const cancel = () => abort.abort(new Error('Связь с владельцем потеряна'));
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  let lease, watch;
  const validate = () => {
    signal.throwIfAborted();
    const job = read(path.join(dir, 'job.json'));
    check(
      job.id === id &&
        job.state === 'running' &&
        job.privateClient === true &&
        !job.cancelRequested &&
        job.ref.sha256 === ref,
    );
    let current;
    try {
      current = read(path.join(root, 'dispatch.json')).lease;
    } catch (error) {
      if (!lease && error.code === 'ENOENT') return false;
      throw error;
    }
    if (!current && !lease) return false;
    check(
      current?.job === id &&
        current.actor === actor &&
        current.client === client &&
        current.ref === ref &&
        !current.closing &&
        Number.isSafeInteger(current.since) &&
        current.since > 0 &&
        current.since <= Date.now() &&
        current.until > Date.now() &&
        current.id,
    );
    lease ??= current;
    check(current.id === lease.id && current.since === lease.since && current.until === lease.until);
    if (!current.openedAt && !lease.openedAt) return false;
    check(
      current.openedAt >= current.since &&
        current.openedAt <= Date.now() &&
        (!lease.openedAt || current.openedAt === lease.openedAt),
    );
    lease = current;
    return true;
  };
  try {
    await new Promise((resolve, reject) => {
      let start = '';
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      process.stdin
        .once('end', cancel)
        .once('error', cancel)
        .on('data', (chunk) => {
          start += chunk;
          if (!'START\n'.startsWith(start)) cancel();
          else if (start === 'START\n') resolve();
        });
    });
    const runner = read(path.join(dir, 'runner.json'));
    check(runner.pid === process.pid && processAlive(runner));
    while (!validate()) await delay(100, undefined, { signal });
    check(performance.now() < deadline);
    clearTimeout(timer);
    watch = setInterval(() => {
      try {
        validate();
      } catch {
        cancel();
      }
    }, 200);
    const options = {
      store: new ArtifactStore(path.join(root, 'store')),
      worker: read(path.join(root, 'worker.json')),
      workRoot: path.join(dir, 'work'),
      outputRoot: path.join(dir, 'results'),
      signal,
      onEvent: (event) => process.stderr.write(JSON.stringify(event) + '\n'),
    };
    return await run({ sha256: ref }, options, Object.freeze({ ...lease }), validate);
  } finally {
    clearInterval(watch);
    clearTimeout(timer);
    process.stdin.pause();
  }
}
