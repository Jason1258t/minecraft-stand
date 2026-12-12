/** Декларация проверки: закреплённые входы и граф шагов, без путей checkout. */
import { checkIdentity, checkRef, canonicalJson, SCHEMA_VERSION } from './contract.mjs';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const invalid = (message) => {
  throw new Error(`Задание стенда: ${message}`);
};
const id = (value, label) => {
  if (typeof value !== 'string' || !identifier.test(value)) invalid(`${label}: недопустимое имя`);
};
const positive = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 1) invalid(`${label}: нужно положительное целое`);
};
const strings = (values, label) => {
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || !v))
    invalid(`${label}: нужен массив строк`);
};
/** Переменные окружения шага: имя как в POSIX, значение — строка без управляющих символов. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ENV_MAX = 64;
function checkEnv(values, label) {
  if (values === undefined) return;
  if (!values || typeof values !== 'object' || Array.isArray(values)) invalid(`${label}: нужен объект`);
  const entries = Object.entries(values);
  if (entries.length > ENV_MAX) invalid(`${label}: до ${ENV_MAX} переменных`);
  for (const [key, value] of entries) {
    if (!ENV_NAME.test(key)) invalid(`${label}: недопустимое имя ${key}`);
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value))
      invalid(`${label}.${key}: строка без перевода строки, до 8192 символов`);
  }
}
export function checkJob(job) {
  if (job?.schemaVersion !== SCHEMA_VERSION) invalid('неподдерживаемая версия');
  id(job.id, 'id');
  checkIdentity(job.runner, 'runner');
  checkRef(job.basePack, 'basePack');
  checkRef(job.candidate, 'candidate');
  for (const name of ['minecraft', 'loader', 'java']) {
    const component = job.environment?.[name];
    if (typeof component?.version !== 'string' || !component.version) invalid(`environment.${name}.version`);
    checkRef(component.distribution, `environment.${name}.distribution`);
  }
  positive(job.limits?.prepareSeconds, 'limits.prepareSeconds');
  positive(job.limits?.totalSeconds, 'limits.totalSeconds');
  if (job.limits.archiveSeconds !== undefined) positive(job.limits.archiveSeconds, 'limits.archiveSeconds');
  positive(job.resources?.memoryMiB, 'resources.memoryMiB');
  strings(job.resources?.capabilities, 'resources.capabilities');
  if (!Array.isArray(job.steps) || !job.steps.length) invalid('нужен хотя бы один шаг');
  const seen = new Set();
  const outputs = new Map();
  for (const step of job.steps) {
    id(step.id, 'step.id');
    if (seen.has(step.id)) invalid(`повтор шага ${step.id}`);
    if (!['client', 'server'].includes(step.kind)) invalid(`шаг ${step.id}: kind`);
    id(step.backend, 'step.backend');
    strings(step.after, 'step.after');
    if (new Set(step.after).size !== step.after.length || step.after.some((ref) => !seen.has(ref)))
      invalid(`шаг ${step.id}: зависимости должны ссылаться на предыдущие шаги`);
    if (step.world?.fromStep && !step.after.includes(step.world.fromStep))
      invalid(`шаг ${step.id}: мир без зависимости`);
    if (step.world?.fromStep && !outputs.get(step.world.fromStep)?.includes('world'))
      invalid(`шаг ${step.id}: исходный шаг не сохраняет мир`);
    if (step.world?.input) checkRef(step.world.input, 'world.input');
    if (step.world?.fromStep && step.world?.input) invalid(`шаг ${step.id}: два источника мира`);
    if (step.scenario) checkRef(step.scenario, 'scenario');
    // Окружение шага доходит до процесса игры поверх базового окружения; профиль графики worker — поверх него.
    checkEnv(step.env, `шаг ${step.id}: env`);
    // Адаптеры шага объявляются именем и параметрами; сам их набор проверяет установленный runner.
    if (step.adapters !== undefined) {
      if (!Array.isArray(step.adapters)) invalid(`шаг ${step.id}: adapters — массив`);
      const names = new Set();
      for (const adapter of step.adapters) {
        if (typeof adapter?.name !== 'string' || !adapter.name) invalid(`шаг ${step.id}: adapters[].name`);
        if (names.has(adapter.name)) invalid(`шаг ${step.id}: адаптер ${adapter.name} повторён`);
        names.add(adapter.name);
        if (
          adapter.options !== undefined &&
          (!adapter.options || typeof adapter.options !== 'object' || Array.isArray(adapter.options))
        )
          invalid(`шаг ${step.id}: ${adapter.name}.options — объект`);
      }
    }
    if (step.rcon !== undefined) {
      if (!step.rcon || typeof step.rcon !== 'object' || Array.isArray(step.rcon))
        invalid(`шаг ${step.id}: rcon — объект`);
      strings(step.rcon.commands ?? [], `шаг ${step.id}: rcon.commands`);
      if ((step.rcon.commands ?? []).some((c) => /[\r\n]/.test(c)))
        invalid(`шаг ${step.id}: rcon.commands — без перевода строки`);
    }
    positive(step.timeoutSeconds, 'step.timeoutSeconds');
    if (!Array.isArray(step.checks) || !step.checks.length) invalid(`шаг ${step.id}: нужны проверки`);
    const checks = new Set();
    for (const check of step.checks) {
      id(check.id, 'check.id');
      id(check.type, 'check.type');
      if (checks.has(check.id)) invalid(`повтор проверки ${check.id}`);
      checks.add(check.id);
    }
    strings(step.artifacts, 'step.artifacts');
    if (step.optionalArtifacts !== undefined) strings(step.optionalArtifacts, 'step.optionalArtifacts');
    seen.add(step.id);
    outputs.set(step.id, step.artifacts);
  }
  // Отчёт о задании: имя и решение модели попадают в каталог отчётов worker.
  if (job.report !== undefined) {
    if (!job.report || typeof job.report !== 'object' || Array.isArray(job.report)) invalid('report — объект');
    if (job.report.name !== undefined && (typeof job.report.name !== 'string' || !job.report.name.trim()))
      invalid('report.name — название отчёта');
    if (job.report.name !== undefined && job.report.name.length > 200) invalid('report.name — до 200 символов');
    if (job.report.decision !== undefined && typeof job.report.decision !== 'string')
      invalid('report.decision — текст решения');
    if (job.report.decision !== undefined && job.report.decision.length > 8000)
      invalid('report.decision — до 8000 символов');
  }
  canonicalJson(job);
  return job;
}
