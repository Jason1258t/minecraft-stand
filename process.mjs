/** Общий процесс client/server: ограниченный журнал, отмена и завершение всей группы. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { watchMac } from './slot.mjs';
import { recordProcess } from './process-identity.mjs';

const execFileAsync = promisify(execFile);
/** Имя файла дампа потоков в каталоге результата шага. */
export const THREAD_DUMP = 'thread-dump.txt';

export async function runProcess({
  executable,
  args,
  cwd,
  env,
  signal,
  output,
  scenario = {},
  onReady = null,
  slot = null,
  maxOutputBytes = 64 * 1024 * 1024,
}) {
  signal?.throwIfAborted();
  const started = Date.now();
  let readyMs = null;
  fs.mkdirSync(output, { recursive: true });
  const out = fs.openSync(path.join(output, 'stdout.log'), 'wx');
  let err;
  try {
    err = fs.openSync(path.join(output, 'stderr.log'), 'wx');
  } catch (error) {
    fs.closeSync(out);
    throw error;
  }
  let child;
  try {
    if (slot)
      args = [
        ...args.slice(0, 1),
        '-Djava.awt.headless=true',
        '-XX:ActiveProcessorCount=' + Math.max(1, Math.floor(slot.cpuQuota / 100)),
        ...args.slice(1),
      ];
    child = spawn(executable, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    fs.closeSync(out);
    fs.closeSync(err);
    throw error;
  }
  const hookAbort = new AbortController();
  const hookSignal = AbortSignal.any([signal, hookAbort.signal].filter(Boolean));
  let readyComplete = false;
  let stopped = false,
    bytes = 0,
    aborted = false,
    ready = false,
    failure = null,
    abortReason = null,
    scenarioStop = false,
    closed = false;
  const tails = new Map([
    [out, ''],
    [err, ''],
  ]);
  const decoders = new Map([
    [out, new StringDecoder('utf8')],
    [err, new StringDecoder('utf8')],
  ]);
  const timers = new Set();
  const readyPattern = scenario.readyPattern ? new RegExp(scenario.readyPattern) : null;
  const watches = (scenario.watch ?? []).map((watch) => ({ ...watch, complete: false, timer: null }));
  const later = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timers.add(timer);
    return timer;
  };
  const kill = (sig) => {
    try {
      if (process.platform === 'win32') child.kill(sig);
      else process.kill(-child.pid, sig);
    } catch {
      /* Группа уже завершена. */
    }
  };
  /**
   * Дамп потоков JVM перед остановкой: после SIGTERM зависшая фаза уже неатрибутируема.
   * Снимается jcmd из того же JDK; недоступность jcmd — не причина отмены.
   */
  let dumpWait = Promise.resolve();
  const dumpThreads = async () => {
    const file = path.join(output, THREAD_DUMP);
    const pid = child?.pid;
    const header = `# Дамп потоков JVM: ${new Date().toISOString()}\n# pid: ${pid ?? 'нет'}\n`;
    const jcmd = /^(java|javaw)$/.test(path.basename(executable)) ? path.join(path.dirname(executable), 'jcmd') : null;
    if (!jcmd || !Number.isSafeInteger(pid)) {
      await fs.promises.writeFile(file, `${header}# Дамп потоков недоступен: нет jcmd или pid\n`).catch(() => {});
      return;
    }
    try {
      const { stdout, stderr } = await execFileAsync(jcmd, [String(pid), 'Thread.print'], {
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      await fs.promises.writeFile(file, `${header}${stdout}${stderr}`);
    } catch (error) {
      await fs.promises
        .writeFile(
          file,
          `${header}# Дамп потоков не снят: ${error.message}\n${error.stdout ?? ''}${error.stderr ?? ''}`,
        )
        .catch(() => {});
    }
  };
  const stop = () => {
    if (stopped || closed) return;
    stopped = true;
    // Отмена и таймаут: сначала дамп потоков, потом остановка группы.
    dumpWait = aborted ? dumpThreads() : Promise.resolve();
    void dumpWait.then(() => {
      if (closed) return;
      if (scenario.stopCommand && child.stdin.writable) child.stdin.write(`${scenario.stopCommand}\n`);
      else kill('SIGTERM');
      later(() => kill('SIGKILL'), (scenario.stopGraceSeconds ?? 5) * 1000);
    });
  };
  let unwatch;
  try {
    if (!Number.isSafeInteger(child.pid)) throw new Error('Не удалось создать процесс');
    const owner = recordProcess(path.join(output, 'process.json'), child.pid);
    if (slot && process.platform === 'darwin')
      unwatch = watchMac(owner, slot, (message) => {
        if (closed) return;
        failure = message;
        kill('SIGTERM');
        later(() => kill('SIGKILL'), 1500);
      });
  } catch (error) {
    failure = error.message;
    stop();
  }
  const onAbort = () => {
    aborted = true;
    abortReason = signal.reason;
    stop();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  child.stdin.on('error', () => {
    /* Закрытие stdin при выходе процесса ожидаемо. */
  });
  const feed = (fd) => (data) => {
    bytes += data.length;
    const remaining = maxOutputBytes - (bytes - data.length);
    try {
      if (remaining > 0) fs.writeSync(fd, data.subarray(0, remaining));
    } catch (error) {
      failure ??= `Не удалось сохранить журнал: ${error.message}`;
      stop();
      return;
    }
    if (bytes > maxOutputBytes) {
      failure ??= 'Превышен размер журнала';
      stop();
      return;
    }
    const tail = (tails.get(fd) + decoders.get(fd).write(data)).slice(-65536);
    tails.set(fd, tail);
    for (const watch of watches) {
      if (tail.includes(watch.until)) {
        watch.complete = true;
        if (watch.timer) clearTimeout(watch.timer);
      }
      if (!stopped && !watch.complete && !watch.timer && tail.includes(watch.after))
        watch.timer = later(() => {
          if (watch.complete || ready || closed) return;
          aborted = true;
          abortReason = new DOMException(`Не дождались ${watch.until}`, 'TimeoutError');
          stop();
        }, watch.timeoutSeconds * 1000);
    }
    if (
      !stopped &&
      !ready &&
      (readyPattern ? readyPattern.test(tail) : scenario.readyText && tail.includes(scenario.readyText))
    ) {
      ready = true;
      readyMs = Date.now() - started;
      for (const command of scenario.commands ?? []) child.stdin.write(`${command}\n`);
      const planned = () => {
        if (!stopped) scenarioStop = true;
        stop();
      };
      // Backend сам решает, когда остановить (например, после кадров клиента).
      if (onReady)
        Promise.resolve()
          .then(() => onReady({ stop: planned, exited: () => closed, signal: hookSignal }, child))
          .then(() => {
            readyComplete = true;
          })
          .catch((error) => {
            failure ??= `Сценарий после готовности: ${error.message}`;
            stop();
          });
      else if (scenario.stopCommand || scenario.stopAfterReady) later(planned, (scenario.holdSeconds ?? 0) * 1000);
    }
  };
  child.stdout.on('data', feed(out));
  child.stderr.on('data', feed(err));
  // Потомки могут держать унаследованные pipe после выхода лидера: ждать close перед kill нельзя.
  child.once('exit', () => kill('SIGKILL'));
  return new Promise((resolve) => {
    child.on('error', (error) => {
      failure = error.message;
    });
    child.on('close', async (code, sig) => {
      closed = true;
      unwatch?.();
      hookAbort.abort(new DOMException('Процесс завершился', 'AbortError'));
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // Дамп потоков должен быть дописан до закрытия шага.
      await dumpWait;
      // Лидер мог оставить дочерний Xvfb/Java: среда не должна пережить шаг.
      kill('SIGKILL');
      fs.closeSync(out);
      fs.closeSync(err);
      const status = aborted
        ? abortReason?.name === 'TimeoutError'
          ? 'timeout'
          : 'cancelled'
        : failure
          ? 'error'
          : // Остановка сигналом по сценарию — ожидаемый исход, не код завершения игры.
            scenarioStop && !scenario.stopCommand
            ? 'stopped'
            : sig
              ? 'error'
              : 'exited';
      resolve({
        process: { status, exitCode: code, signal: sig },
        timing: { readyMs, durationMs: Date.now() - started },
        checks: [
          ...(scenario.readyText || scenario.readyPattern
            ? [{ name: 'Готовность процесса', status: ready ? 'passed' : 'failed' }]
            : []),
          ...(ready && onReady
            ? [{ name: 'Действия после готовности завершены', status: readyComplete ? 'passed' : 'failed' }]
            : []),
        ],
        error: failure,
        // Дамп потоков снимается при отмене и таймауте: без него зависшая фаза не видна.
        diagnostics: { threadDump: aborted ? THREAD_DUMP : null },
      });
    });
  });
}
