import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { digest } from './passport.mjs';
import { relativeFile } from './files.mjs';

// Только две уже существующие побайтно одинаковые локальные копии одного журнала.
// Изменение ссылки не затрагивает индекс, дерево CAS или состав отчёта.
async function inspect(root, file, expected) {
  const full = path.join(root, relativeFile(file));
  if ((await fs.realpath(full)) !== path.join(await fs.realpath(root), file)) return null;
  const stat = await fs.lstat(full);
  if (stat.size > 32 * 1024 ** 2 || !stat.isFile() || stat.size !== expected.size || stat.nlink !== 1) return null;
  if (
    createHash('sha256')
      .update(await fs.readFile(full))
      .digest('hex') !== expected.sha256
  )
    return null;
  return { full, stat };
}

export async function planRetention({ reports, jobs, days, before, confirm }) {
  if (!Number.isInteger(days) || days < 1 || days > 3650 || !Number.isSafeInteger(before) || before > Date.now())
    throw new Error('Проверьте срок хранения и дату плана');
  const candidates = [];
  for (const report of reports.list({ limit: 0 })) {
    if (report.createdAt > before - days * 86400000) continue;
    const job = jobs.get(report.jobId);
    if (!job?.output || !job.finishedAt || job.id !== report.id) continue;
    for (const file of report.files) {
      if (!/^[a-zA-Z0-9_-]+\/(?:logs\/latest|stdout|stderr)\.log$/.test(file.name)) continue;
      candidates.push({ id: job.id, file });
    }
  }
  const verified = [];
  let bytes = 0;
  const files = [];
  for (const { id, file } of candidates) {
    const original = await inspect(jobs.get(id).output, file.name, file).catch(() => null);
    const copy = await inspect(reports.dir(id), file.name, file).catch(() => null);
    if (!original || !copy || original.stat.dev !== copy.stat.dev) continue;
    verified.push({ original, copy });
    bytes += file.size;
    files.push({ id, name: file.name, sha256: file.sha256, size: file.size });
  }
  const plan = digest({ days, before, files });
  if (confirm && (plan !== confirm || Date.now() - before > 300000)) throw new Error('План изменился или устарел');
  if (confirm) {
    for (const { original, copy } of verified) {
      const staged = copy.full + '.' + randomUUID();
      await fs.link(original.full, staged);
      try {
        const linked = await fs.lstat(staged);
        const destination = await fs.lstat(copy.full);
        if (
          linked.ino !== original.stat.ino ||
          destination.ino !== copy.stat.ino ||
          linked.mtimeMs !== original.stat.mtimeMs ||
          destination.mtimeMs !== copy.stat.mtimeMs
        )
          throw new Error('Состав копий изменился');
        await fs.rename(staged, copy.full);
      } finally {
        await fs.rm(staged, { force: true });
      }
    }
  }
  return { days, before, plan, bytes, files, applied: Boolean(confirm) };
}
