/** Проверки приёмки общие для client/server, исход процесса хранится отдельно. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { relativeFile } from './files.mjs';
export const BUILTIN_CHECKS = [
  'process-exit',
  'log-contains',
  'log-absent',
  'file-exists',
  'file-contains',
  'log-matches',
];

/** types — проверки, объявленные адаптерами шага: { тип: fn(context, check) → passed }. */
export function validateCheck(check, types = {}) {
  if (!BUILTIN_CHECKS.includes(check.type) && !Object.hasOwn(types, check.type))
    throw new Error(`Неизвестная проверка: ${check.type}`);
  if (
    ['log-contains', 'log-absent', 'file-contains'].includes(check.type) &&
    (typeof check.text !== 'string' || !check.text)
  )
    throw new Error(`Проверка ${check.id}: нужен text`);
  if (['file-exists', 'file-contains'].includes(check.type)) relativeFile(check.path);
  if (check.type === 'log-matches') {
    if (typeof check.pattern !== 'string' || !check.pattern) throw new Error('Для log-matches нужен pattern');
    new RegExp(check.pattern);
  }
  if (check.type === 'process-exit' && check.code !== undefined && !Number.isInteger(check.code))
    throw new Error('Ожидаемый код — целое число');
}
export async function evaluateChecks(checks, { game, output, outcome, types = {}, context = {} }) {
  let logs = null;
  const result = [];
  for (const check of checks) {
    validateCheck(check, types);
    let passed;
    if (!BUILTIN_CHECKS.includes(check.type)) passed = Boolean(types[check.type](context, check));
    else if (check.type === 'process-exit')
      passed = outcome.status === 'exited' && outcome.exitCode === (check.code ?? 0);
    else if (check.type === 'file-contains') {
      // Настройки, которые правит адаптер, проверяются прямо в подготовленной среде шага.
      const file = path.join(game, check.path);
      const content = await fs.readFile(file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      passed = content !== null && content.includes(check.text);
    } else if (check.type === 'file-exists') {
      let current = game;
      passed = true;
      for (const part of check.path.split('/')) {
        current = path.join(current, part);
        const stat = await fs.lstat(current).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (!stat || stat.isSymbolicLink()) {
          passed = false;
          break;
        }
      }
      if (passed) passed = (await fs.lstat(current)).isFile();
    } else {
      logs ??= (
        await Promise.all(['stdout.log', 'stderr.log'].map((name) => fs.readFile(path.join(output, name), 'utf8')))
      ).join('\n');
      passed =
        check.type === 'log-matches'
          ? new RegExp(check.pattern).test(logs)
          : logs.includes(check.text) === (check.type === 'log-contains');
    }
    result.push({ name: check.id, status: passed ? 'passed' : 'failed' });
  }
  return result;
}
