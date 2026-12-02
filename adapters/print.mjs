/**
 * Проверка печати схем: в игру кладётся сценарий (KubeJS или другой вход задания), он печатает схемы пушкой и пишет
 * свои события строками `[CT] …` в журнал сервера. Ядру не нужно знать ни Create, ни формат схем: адаптер читает
 * журнал, сохраняет события артефактом и превращает итог в проверки. Сам сценарий и схемы приходят входами задания.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { relativeFile } from '../files.mjs';

const MARK = '[CT] ';
const DEFAULT_LOG = 'logs/kubejs/server.log';

/** События сценария печати из журнала: машиночитаемые `R {json}` и текстовые строки. */
export function parsePrintLog(source) {
  const events = [];
  const plain = [];
  for (const line of source.split('\n')) {
    const at = line.indexOf(MARK);
    if (at < 0) continue;
    const rest = line.slice(at + MARK.length).trim();
    if (rest.startsWith('R {')) {
      try {
        events.push(JSON.parse(rest.slice(2)));
        continue;
      } catch {
        /* Оборванная строка — как текст. */
      }
    }
    plain.push(rest);
  }
  return {
    events,
    plain,
    started: plain.some((line) => line === 'старт' || line.startsWith('ОШИБКА старта')),
    done: plain.some((line) => /^(ВСЁ|ОШИБКА)/.test(line)),
    failed: plain.some((line) => /^ОШИБКА/.test(line)),
  };
}

/**
 * options: { log?: 'logs/kubejs/server.log', minEvents?: 1 }
 * К приёмке добавляются: сценарий начался, сценарий завершился, событий не меньше minEvents.
 * Тип `print-events` в задании: { type: "print-events", status?, min? } — событий (по статусу) не меньше min.
 */
export const printCheck = {
  checkTypes: {
    'print-events': (context, check) => {
      const events = context.state.print?.events ?? [];
      const wanted = events.filter(
        (event) =>
          (check.status === undefined || event.status === check.status) &&
          (check.event === undefined || event.ev === check.event) &&
          (check.site === undefined || event.site === check.site) &&
          (check.label === undefined || event.label === check.label),
      );
      return wanted.length >= (check.min ?? 1);
    },
  },
  validate(step, options) {
    if (step.kind !== 'server') throw new Error('print: только серверный шаг');
    const names = (step.adapters ?? []).map((a) => a.name);
    if (names.includes('rcon') && names.indexOf('rcon') > names.indexOf('print'))
      throw new Error('print: адаптер rcon должен запускать сценарий до ожидания печати');
    if (options.log !== undefined) relativeFile(options.log);
    if (options.minEvents !== undefined && (!Number.isSafeInteger(options.minEvents) || options.minEvents < 0))
      throw new Error('print.minEvents: неотрицательное целое');
  },
  async onReady({ game, signal, exited }, options) {
    const file = path.join(game, relativeFile(options.log ?? DEFAULT_LOG));
    while (true) {
      signal?.throwIfAborted();
      const source = await fs.readFile(file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (parsePrintLog(source).done) return;
      if (exited()) throw new Error('Процесс завершился до окончания печати');
      await delay(500, undefined, { signal });
    }
  },
  async afterRun({ game, output, state }, options) {
    const file = path.join(game, relativeFile(options.log ?? DEFAULT_LOG));
    const source = await fs.readFile(file, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (source === null)
      return [{ name: `Сценарий печати: нет журнала ${options.log ?? DEFAULT_LOG}`, status: 'failed' }];
    const parsed = parsePrintLog(source);
    state.print = parsed;
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'print.json'), JSON.stringify(parsed, null, 2) + '\n');
    const checks = [
      { name: 'Сценарий печати начался', status: parsed.started ? 'passed' : 'failed' },
      {
        name: 'Сценарий печати завершился',
        status: parsed.done ? 'passed' : 'failed',
      },
      ...(parsed.events.some(
        (event) => event.ev === 'error' || (event.ev === 'report' && (event.mismatch !== 0 || event.stall)),
      )
        ? [{ name: 'Печать без ошибок и расхождений', status: 'failed' }]
        : []),
      {
        name: 'Печать содержит итоговый отчёт',
        status: parsed.events.some((event) => event.ev === 'report') ? 'passed' : 'failed',
      },
      ...(parsed.failed ? [{ name: 'Сценарий печати сообщил об ошибке', status: 'failed' }] : []),
    ];
    const min = options.minEvents ?? 1;
    if (min > 0)
      checks.push({
        name: `События печати: ${parsed.events.length}`,
        status: parsed.events.length >= min ? 'passed' : 'failed',
      });
    return checks;
  },
};
