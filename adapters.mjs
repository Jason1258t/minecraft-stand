/**
 * Подключаемые адаптеры шага: конкретная сборка и её обходы (TFC, совместимость NeoForge, проверки печати)
 * описываются заданием, а не правкой ядра. Набор установленных адаптеров входит в SHA256 runner.
 *
 * Адаптер объявляет только те ловушки, которые ему нужны (все получают параметры задания вторым аргументом):
 *   validate(step, options) — проверить параметры до подготовки;
 *   prepare(context)        — изменить game dir (после материализации входов, до backend.prepare);
 *   launchArgs(context)     — дополнительные аргументы JVM;
 *   onReady(context)        — после готовности процесса (например, команды по RCON); шаг останавливает backend;
 *   afterRun(context)       — проверки по итогам шага и артефакты;
 *   checkTypes              — свои типы проверок задания: { тип: fn(context, check) → passed };
 *   release(context)        — освободить ресурсы при любом исходе.
 */
import { fml, voxy, fancymenu } from './adapters/client-compat.mjs';
import { worldPreset } from './adapters/world-preset.mjs';
import { rcon } from './adapters/rcon.mjs';
import { awaitLog } from './adapters/await-log.mjs';
import { mods } from './adapters/mods.mjs';
import { tfcClient } from './adapters/tfc-client.mjs';
import { printCheck } from './adapters/print.mjs';

export const ADAPTERS = Object.freeze({
  'await-log': awaitLog,
  mods,
  'tfc-client': tfcClient,
  fml,
  voxy,
  fancymenu,
  'world-preset': worldPreset,
  rcon,
  print: printCheck,
});

/** Шаги задания → список адаптеров: [{ name, options, adapter }]. */
export function stepAdapters(step) {
  const list = step.adapters ?? [];
  if (!Array.isArray(list)) throw new Error(`Шаг ${step.id}: adapters — массив`);
  const seen = new Set();
  return list.map((entry) => {
    if (typeof entry?.name !== 'string' || !entry.name) throw new Error(`Шаг ${step.id}: adapters[].name`);
    const adapter = ADAPTERS[entry.name];
    if (!adapter) throw new Error(`Шаг ${step.id}: неизвестный адаптер ${entry.name}`);
    if (seen.has(entry.name)) throw new Error(`Шаг ${step.id}: адаптер ${entry.name} повторён`);
    seen.add(entry.name);
    const options = entry.options ?? {};
    if (typeof options !== 'object' || Array.isArray(options)) throw new Error(`Шаг ${step.id}: options — объект`);
    adapter.validate?.(step, options);
    return { name: entry.name, options, adapter };
  });
}

/** Типы проверок всех адаптеров шага: { тип: функция(context, check) → status } */
export function adapterCheckTypes(adapters) {
  const types = {};
  for (const { name, adapter } of adapters)
    for (const [type, evaluate] of Object.entries(adapter.checkTypes ?? {})) {
      if (types[type])
        throw new Error(`Тип проверки ${type} объявлен двумя адаптерами ${types[type].adapter} и ${name}`);
      if (typeof evaluate !== 'function') throw new Error(`Адаптер ${name}: тип проверки ${type} — не функция`);
      types[type] = Object.assign(evaluate, { adapter: name });
    }
  return types;
}
