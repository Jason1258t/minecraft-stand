/**
 * tools/stand-scene.mjs
 *
 * Общий вспомогательный модуль клиентских сцен Minecraft-стенда.
 * Гарантирует: сцена (END) не завершается, пока все запланированные снимки
 * (кадры / скриншоты) не будут сохранены.
 *
 * Реализует вариант 2 задачи #499: общий счётчик ожидающих снимков; END ждёт
 * нуля со счётчиком, таймаутом и явной ошибкой. Реализует вариант 1:
 * Scene.shot завершает действие только после callback сохранения.
 *
 * Область — только сцена и её снимки. Не расширяется на иные части стенда.
 * Не зависит от игрового бэкенда, очереди и транспорта стенда.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Один снимок сцены: имя, статус и результат (или ошибка) сохранения. */
export class SceneSnapshot {
  constructor(name) {
    this.name = name;
    this.status = 'pending'; // 'pending' | 'saved' | 'failed'
    this.result = undefined;
    this.error = undefined;
    this.settled = false;
    this.promise = undefined;
  }
}

/** Координатор снимков одной сцены. */
export class SceneSnapshotCoordinator {
  constructor() {
    this.snapshots = new Map();
    this.order = [];
  }

  /**
   * Регистрирует снимок и дожидается callback сохранения (вариант 1).
   * `capture` — функция сохранения снимка, возвращающая промис.
   * Возвращает промис результата сохранения (или ошибку записи).
   * Сцена не считает снимок сохранённым, пока не разрешится callback.
   */
  shot(name, capture) {
    if (typeof name !== 'string' || !name) {
      throw new Error('Scene.shot: имя снимка должно быть непустой строкой');
    }
    if (this.snapshots.has(name)) {
      throw new Error(`Scene.shot: снимок '${name}' уже зарегистрирован`);
    }
    if (typeof capture !== 'function') {
      throw new Error('Scene.shot: capture должен быть функцией, возвращающей промис');
    }

    const snap = new SceneSnapshot(name);
    this.snapshots.set(name, snap);
    this.order.push(name);

    const promise = (async () => {
      try {
        snap.result = await capture();
        snap.status = 'saved';
        return snap.result;
      } catch (error) {
        snap.status = 'failed';
        snap.error = error;
        throw error;
      } finally {
        snap.settled = true;
      }
    })();
    snap.promise = promise;
    return promise;
  }

  /** Количество снимков, ещё не сохранённых (ожидающих callback). */
  pendingCount() {
    return this.order.filter((n) => !this.snapshots.get(n).settled).length;
  }

  /**
   * END сцены: дожидается сохранения всех снимков (вариант 2).
   * Ждёт, пока счётчик ожидающих не станет ноль, с таймаутом и явной ошибкой.
   * Возвращает сводку по всем снимкам.
   */
  async end(timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('END сцены: timeoutMs должен быть положительным числом');
    }

    const deadline = Date.now() + timeoutMs;
    const tickMs = 50;
    while (this.pendingCount() > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const unsettled = this.order
          .filter((n) => !this.snapshots.get(n).settled)
          .map((n) => this.snapshots.get(n).name);
        throw new Error(
          `END сцены: не дождались сохранения ${unsettled.length} снимка(ов) за ${timeoutMs} мс: ${unsettled.join(', ')}`
        );
      }
      const waitMs = Math.min(tickMs, remaining);
      // Либо какой-то ожидающий снимок settled, либо тик для перепроверки дедлайна.
      const pendingPromises = this.order
        .filter((n) => !this.snapshots.get(n).settled)
        .map((n) => this.snapshots.get(n).promise);
      await Promise.race([
        ...pendingPromises.map((p) => Promise.resolve(p).then(() => true)),
        new Promise((resolve) => setTimeout(resolve, waitMs, false)),
      ]);
    }

    return this.summary();
  }

  /** Сводка по всем снимкам сцены. */
  summary() {
    return {
      snapshots: this.order.map((n) => {
        const s = this.snapshots.get(n);
        return {
          name: s.name,
          status: s.status,
          result: s.result,
          error: s.error ? String(s.error) : undefined,
        };
      }),
      saved: this.order.filter((n) => this.snapshots.get(n).status === 'saved').length,
      failed: this.order.filter((n) => this.snapshots.get(n).status === 'failed').length,
      pending: this.pendingCount(),
    };
  }
}

export default { SceneSnapshotCoordinator, SceneSnapshot };
