/** Свой виртуальный экран шага: Xvfb на свободном номере, собственный Xauthority, снимки закреплённой Java. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CAPTURE_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'capture', 'Capture.java');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Xauthority: FamilyLocal + hostname + номер экрана + MIT-MAGIC-COOKIE-1 (формат libXau). */
export function xauthority(display, cookie, host = os.hostname()) {
  const field = (value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(256);
  return Buffer.concat([family, field(host), field(String(display)), field('MIT-MAGIC-COOKIE-1'), field(cookie)]);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Запуск Xvfb. Номер ищется атомарно по lock-файлу, который Xvfb создаёт сам: занятый номер даёт отказ и
 * следующий кандидат. → { display, env, stop() }
 */
export async function startDisplay({ xvfb, dir, size = [1280, 720], signal, first = 90, attempts = 40 }) {
  if (typeof xvfb !== 'string' || !path.isAbsolute(xvfb)) throw new Error('worker.display.xvfb: нужен абсолютный путь');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const auth = path.join(dir, 'Xauthority');
  const cookie = randomBytes(16);
  for (let n = first; n < first + attempts; n++) {
    signal?.throwIfAborted();
    const lock = `/tmp/.X${n}-lock`;
    if (fs.existsSync(lock) || fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
    await fsp.writeFile(auth, xauthority(n, cookie), { mode: 0o600 });
    const log = fs.openSync(path.join(dir, `xvfb-${n}.log`), 'w');
    const child = spawn(
      xvfb,
      [`:${n}`, '-screen', '0', `${size[0]}x${size[1]}x24`, '-nolisten', 'tcp', '-auth', auth, '-noreset'],
      { stdio: ['ignore', log, log], detached: true },
    );
    fs.closeSync(log);
    let exited = false;
    child.once('exit', () => (exited = true));
    child.once('error', () => (exited = true));
    const socket = `/tmp/.X11-unix/X${n}`;
    for (let i = 0; i < 100 && !exited && !fs.existsSync(socket); i++) await sleep(100);
    if (exited || !fs.existsSync(socket)) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Уже вышел: номер занят другим экраном. */
      }
      continue;
    }
    const stop = async () => {
      if (exited) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        return;
      }
      for (let i = 0; i < 50 && !exited && alive(child.pid); i++) await sleep(100);
      if (!exited)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* Завершился между проверками. */
        }
    };
    return { display: `:${n}`, env: { DISPLAY: `:${n}`, XAUTHORITY: auth }, stop };
  }
  throw new Error('Не удалось поднять Xvfb: нет свободного номера экрана');
}

/** Снимок экрана: java Capture.java out.png → { colors } или ошибка. Только закреплённая Java шага. */
export function captureFrame({ java, env, file, signal, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(java, ['-Djava.awt.headless=false', CAPTURE_SOURCE, file], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    });
    let out = '';
    child.stdout.on('data', (d) => (out = (out + d).slice(-4096)));
    child.stderr.on('data', (d) => (out = (out + d).slice(-4096)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const colors = Number(/colors=(\d+)/.exec(out)?.[1]);
      if (code === 0 && Number.isInteger(colors)) resolve({ colors });
      else reject(new Error(`Снимок экрана не получен: ${out.trim() || `код ${code}`}`));
    });
  });
}
