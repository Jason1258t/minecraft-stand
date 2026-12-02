/** Декларативное ожидание журнала после команд; timeout/cancel ограничивает шаг. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { relativeFile } from '../files.mjs';

export const awaitLog = {
  validate(step, options) {
    relativeFile(options.file);
    if (typeof options.pattern !== 'string' || !options.pattern)
      throw new Error('await-log.pattern: непустое выражение');
    new RegExp(options.pattern);
  },
  async onReady({ game, signal, exited, state }, options) {
    const pattern = new RegExp(options.pattern);
    while (true) {
      signal?.throwIfAborted();
      if (state.rcon?.scenario?.stopped) throw new Error('Ожидание пропущено: сценарий команд провален');
      const text = await fs.readFile(path.join(game, options.file), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (pattern.test(text)) return;
      if (exited()) throw new Error('Игра завершилась до ожидаемого события');
      await delay(500, undefined, { signal });
    }
  },
};
