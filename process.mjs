/** Общий процесс client/server: ограниченный журнал, отмена и завершение всей группы. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { recordProcess } from './process-identity.mjs';

export async function runProcess({
  executable,
  args,
  cwd,
  env,
  signal,
  output,
  scenario = {},
  onReady = null,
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
  const stop = () => {
    if (stopped || closed) return;
    stopped = true;
    if (scenario.stopCommand && child.stdin.writable) child.stdin.write(`${scenario.stopCommand}\n`);
    else kill('SIGTERM');
    later(() => kill('SIGKILL'), (scenario.stopGraceSeconds ?? 5) * 1000);
  };
  try {
    if (!Number.isSafeInteger(child.pid)) throw new Error('Не удалось создать процесс');
    recordProcess(path.join(output, 'process.json'), child.pid);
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
          .then(() => onReady({ stop: planned, exited: () => closed, signal: hookSignal }))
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
    child.on('close', (code, sig) => {
      closed = true;
      hookAbort.abort(new DOMException('Процесс завершился', 'AbortError'));
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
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
      });
    });
  });
}
