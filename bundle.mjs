/** Фиксация локальных входов и перенос только транзитивного замыкания байтов задания. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkJob } from './job.mjs';
import { checkRef } from './contract.mjs';
import { installedIdentity } from './identity.mjs';

function slots(job) {
  return [
    [job, 'basePack', true],
    [job, 'candidate', true],
    ...['minecraft', 'loader', 'java'].map((name) => [job.environment[name], 'distribution', true]),
    ...job.steps.flatMap((step) => [
      ...(step.scenario ? [[step, 'scenario', false]] : []),
      ...(step.world?.input ? [[step.world, 'input', true]] : []),
    ]),
  ];
}
export async function freezeJob(spec, store, { base = process.cwd(), signal } = {}) {
  const job = structuredClone(spec);
  job.runner ??= await installedIdentity();
  for (const [owner, key, tree] of slots(job)) {
    const ref = owner[key];
    if (tree && ref?.directory) owner[key] = await store.captureTree(path.resolve(base, ref.directory), { signal });
    else if (!tree && ref?.file) owner[key] = await store.putFile(path.resolve(base, ref.file), { signal });
    else if (!tree && Object.hasOwn(ref ?? {}, 'inline')) owner[key] = await store.putJSON(ref.inline);
    else checkRef(ref, key);
  }
  checkJob(job);
  const ref = await store.putJSON(job);
  // Закреплённые SHA256 дистрибутивов worker могут отсутствовать у отправителя: их проверит worker.
  await jobClosure(job, store, { signal, available: true });
  return { job, ref };
}
/**
 * Все байты задания. available=true — для отправителя: входы, которых у него нет (дистрибутивы, заранее
 * зарегистрированные на worker через capture), пропускаются; полноту замыкания проверяет worker при постановке.
 */
export async function jobClosure(job, store, { signal, available = false, remoteWorld = false } = {}) {
  checkJob(job);
  const refs = new Map();
  const present = async (ref) => {
    const st = await fs.lstat(store.file(ref)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return Boolean(st?.isFile());
  };
  for (const [owner, key, tree] of slots(job)) {
    if (key === 'input' && owner.fromJob && (available || remoteWorld)) continue;
    const ref = owner[key];
    if (available && !(await present(ref))) continue;
    refs.set(ref.sha256, ref);
    if (tree) {
      const manifest = await store.tree(ref, { signal });
      for (const file of manifest.files) refs.set(file.sha256, { sha256: file.sha256, size: file.size });
    }
  }
  // Проверяем потоковым копированием при передаче; здесь проверяем наличие без чтения больших JAR в память.
  for (const ref of refs.values()) {
    signal?.throwIfAborted();
    const st = await fs.lstat(store.file(ref)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (st?.isFile() && (ref.size === undefined || st.size === ref.size)) continue;
    if (available && !st) {
      refs.delete(ref.sha256);
      continue;
    }
    throw new Error(`Нет байтов входа ${ref.sha256}`);
  }
  return [...refs.values()];
}
export async function transferJob(ref, from, to, { signal, remoteWorld = false } = {}) {
  const job = checkJob(await from.json(ref, { signal }));
  const closure = [ref, ...(await jobClosure(job, from, { signal, available: true }))];
  for (const input of closure) {
    const existing = await fs.lstat(to.file(input)).catch(() => null);
    if (existing?.isFile() && (input.size === undefined || existing.size === input.size)) continue;
    const copied = await to.putFile(from.file(input), { signal });
    if (copied.sha256 !== input.sha256 || (input.size !== undefined && copied.size !== input.size))
      throw new Error(`Изменились байты входа ${input.sha256}`);
  }
  // Входы, которых не было у отправителя, должны уже лежать у получателя.
  await jobClosure(job, to, { signal, remoteWorld });
  return { job, ref };
}
