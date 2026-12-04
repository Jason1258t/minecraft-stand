/**
 * Отчёты стенда: единый каталог на сервере worker и лёгкая БД (SQLite).
 *
 * Отчёт — снимок одного задания: имя, timestamp, решение модели (decision) и итог приёмки, а рядом — файлы
 * задания: снимки экрана и кадры, журналы, скрипты сценария. Каталог — <root>/reports/<id>/, индекс — <root>/reports.db.
 * Модуль ничего не знает про TFC: отчёт складывает любой worker, читает его через публичный API.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { relativeFile } from './files.mjs';

// node:sqlite в Node 22 печатает ExperimentalWarning на каждый запуск — глушим только его
const emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...a));
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emit;

export const REPORT_ID = /^stand-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Имя файла внутри отчёта: относительный путь без ссылок и выхода за каталог */
const safeName = (name) => {
  if (typeof name !== 'string' || !name || name.length > 240) return null;
  try {
    relativeFile(name);
  } catch {
    return null;
  }
  return name;
};
const MAX_FILES = 500;
const MAX_FILE_BYTES = 32 * 1024 ** 2;
const MAX_REPORT_BYTES = 256 * 1024 ** 2;
const MAX_NAME = 200;
const MAX_DECISION = 8000;

const SCHEMA = `
pragma journal_mode = wal;
create table if not exists reports (
  id text primary key,
  created_at integer not null,
  name text not null,
  decision text not null default '',
  verdict text not null default 'unknown',
  job_id text not null,
  author text not null default '',
  size integer not null default 0,
  files text not null default '[]'
);
create index if not exists reports_created on reports(created_at);
create index if not exists reports_job on reports(job_id);
`;

/** Файлы результата задания, которые попадают в отчёт: диагностика, кадры и снимки, без миров */
const STEP_ARTIFACTS = ['logs', 'frames', 'screenshots', 'crashes'];
/** Файлы шага в корне каталога результата: консоль процесса, дамп потоков и pid. */
const STEP_FILES = ['stdout.log', 'stderr.log', 'thread-dump.txt', 'process.json'];

const out = (row) => ({
  id: row.id,
  createdAt: row.created_at,
  name: row.name,
  decision: row.decision,
  verdict: row.verdict,
  jobId: row.job_id,
  author: row.author,
  size: row.size,
  files: JSON.parse(row.files),
});

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Каталог отчётов и его индекс.
 * maxTotal — сколько отчётов могут занимать на диске, minFree — сколько свободного места оставить.
 */
export async function openReports(root, { maxTotal = 5 * 1024 ** 3, minFree = 1024 ** 3 } = {}) {
  root = path.resolve(root);
  const dir = path.join(root, 'reports');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(root, 'reports.db'));
  db.exec(SCHEMA);
  const q = {
    list: db.prepare('select * from reports order by created_at desc, id'),
    listLimit: db.prepare('select * from reports order by created_at desc, id limit ?'),
    get: db.prepare('select * from reports where id = ?'),
    byJob: db.prepare('select * from reports where job_id = ?'),
    total: db.prepare('select coalesce(sum(size), 0) s from reports'),
    add: db.prepare(
      `insert into reports (id, created_at, name, decision, verdict, job_id, author, size, files)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set created_at = excluded.created_at, name = excluded.name,
         decision = excluded.decision, verdict = excluded.verdict, author = excluded.author,
         size = excluded.size, files = excluded.files`,
    ),
    del: db.prepare('delete from reports where id = ?'),
  };
  const reportDir = (id) => path.join(dir, id);

  function get(id) {
    if (!REPORT_ID.test(id ?? '')) return null;
    const row = q.get.get(id);
    return row ? out(row) : null;
  }

  /** Файл отчёта: имя проверяется, выход за каталог невозможен */
  function file(id, name) {
    const report = get(id);
    if (!report) return null;
    const rel = safeName(name);
    if (!rel) return null;
    const full = path.join(reportDir(id), rel);
    const relative = path.relative(reportDir(id), full);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    const st = fs.statSync(full, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    return { path: full, size: st.size, sha256: report.files.find((f) => f.name === rel)?.sha256 ?? null };
  }

  /**
   * Новый отчёт или обновление существующего (тот же id).
   * report: { id, createdAt, name, decision, verdict, jobId, author, files: [{ name, source | bytes }] }
   */
  async function add(report) {
    const id = report?.id;
    if (!REPORT_ID.test(id ?? '')) throw new Error('Некорректный id отчёта');
    const name =
      String(report.name ?? '')
        .trim()
        .slice(0, MAX_NAME) || id;
    const decision = String(report.decision ?? '').slice(0, MAX_DECISION);
    const verdict = ['passed', 'failed', 'unknown'].includes(report.verdict) ? report.verdict : 'unknown';
    const author = String(report.author ?? '').slice(0, 60);
    const createdAt = Number.isSafeInteger(report.createdAt) ? report.createdAt : Date.now();
    const target = reportDir(id);
    // Каталог собирается целиком и подменяется: в отчёте нет файлов прошлой версии.
    const staging = `${target}.new-${randomUUID()}`;
    await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
    const files = [];
    let size = 0;
    for (const entry of (report.files ?? []).slice(0, MAX_FILES)) {
      const name = safeName(entry?.name);
      if (!name) continue;
      const bytes = entry.bytes ?? (await fsp.readFile(entry.source).catch(() => null));
      if (!bytes?.length || bytes.length > MAX_FILE_BYTES) continue;
      if (size + bytes.length > MAX_REPORT_BYTES) break;
      const target_file = path.join(staging, name);
      await fsp.mkdir(path.dirname(target_file), { recursive: true });
      await fsp.writeFile(target_file, bytes);
      files.push({ name, size: bytes.length, sha256: sha256(bytes) });
      size += bytes.length;
    }
    const used = q.total.get().s - (q.get.get(id)?.size ?? 0);
    if (used + size > maxTotal) {
      await fsp.rm(staging, { recursive: true, force: true });
      throw new Error('Каталог отчётов переполнен');
    }
    const st = await fsp.statfs(root).catch(() => null);
    if (st && st.bavail * st.bsize - size < minFree) {
      await fsp.rm(staging, { recursive: true, force: true });
      throw new Error('На диске мало места для отчёта');
    }
    const metadata = {
      schemaVersion: 1,
      id,
      createdAt,
      name,
      decision,
      verdict,
      jobId: report.jobId ?? id,
      author,
      files,
      size,
      job: report.job ?? null,
      steps: report.steps ?? [],
    };
    await fsp.writeFile(path.join(staging, 'report.json'), `${JSON.stringify(metadata, null, 2)}\n`);
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.rename(staging, target);
    q.add.run(id, createdAt, name, decision, verdict, metadata.jobId, author, size, JSON.stringify(files));
    return get(id);
  }

  function remove(id) {
    const report = get(id);
    if (!report) return null;
    q.del.run(id);
    fs.rmSync(reportDir(id), { recursive: true, force: true });
    return report;
  }

  return {
    root: dir,
    dir: (id) => reportDir(id),
    list: ({ limit = 200 } = {}) => {
      const rows = Number.isSafeInteger(limit) && limit > 0 && limit <= 1000 ? q.listLimit.all(limit) : q.list.all();
      return rows.map(out);
    },
    get,
    file,
    add,
    remove,
    /** Отчёт по заданию: одно задание — один отчёт */
    byJob: (jobId) => {
      const row = q.byJob.get(jobId);
      return row ? out(row) : null;
    },
  };
}

/**
 * Файлы задания для отчёта: результаты и паспорт, пошаговые журналы, кадры и снимки экрана, скрипты сценария.
 * Мир и другие тяжёлые деревья в отчёт не попадают.
 */
export async function collectReportFiles({ output, declaration, store, signal } = {}) {
  const files = [];
  const add = (name, source) => files.push({ name, source });
  if (output) {
    for (const name of ['result.json', 'passport.json', 'events.jsonl']) add(name, path.join(output, name));
    let steps = [];
    try {
      steps = (await fsp.readdir(output, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      steps = [];
    }
    for (const step of steps.sort()) {
      add(`${step}/result.json`, path.join(output, step, 'result.json'));
      // Консоль процесса и дамп потоков: без них зависшая фаза неатрибутируема.
      for (const file of STEP_FILES) {
        const source = path.join(output, step, file);
        const exists = await fsp.stat(source).then(
          (stat) => stat.isFile(),
          () => false,
        );
        if (exists) files.push({ name: `${step}/${file}`, source });
      }
      for (const artifact of STEP_ARTIFACTS) {
        const base = path.join(output, step, artifact);
        const walk = async (prefix = '') => {
          let entries = [];
          try {
            entries = await fsp.readdir(path.join(base, prefix), { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            signal?.throwIfAborted();
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) await walk(rel);
            else if (entry.isFile() && rel.length <= 120)
              files.push({ name: `${step}/${artifact}/${rel}`, source: path.join(base, rel) });
          }
        };
        await walk();
      }
    }
  }
  if (declaration) {
    files.push({ name: 'declaration.json', bytes: Buffer.from(`${JSON.stringify(declaration, null, 2)}\n`) });
    for (const step of declaration.steps ?? []) {
      if (!step.scenario?.sha256) continue;
      const bytes = await store?.read(step.scenario, { signal }).catch(() => null);
      if (bytes?.length) files.push({ name: `scripts/${step.id}.json`, bytes });
    }
  }
  return files;
}
