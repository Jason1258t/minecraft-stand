/** Веб-сервер KubeJS в копии стенда: он не нужен для приёмки и крутит busy-spin на пустом сокете. */
import fs from 'node:fs/promises';
import path from 'node:path';

/** Путь конфигурации веб-сервера KubeJS относительно каталога игры. */
export const WEB_SERVER = path.join('kubejs', 'config', 'web_server.json');

/**
 * Выключает веб-сервер KubeJS в копии шага: остальные ключи конфигурации сохраняются.
 * enabled: true — оставить как есть. Возвращает состояние { present, enabled, changed, error }.
 */
export async function applyKubejsWebServer(game, { enabled = false } = {}) {
  const file = path.join(game, WEB_SERVER);
  const source = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (source === null) return { present: false, enabled: false, changed: false, error: null };
  let config = null;
  let error = null;
  try {
    config = JSON.parse(source);
  } catch (caught) {
    error = caught.message;
  }
  const usable = config && typeof config === 'object' && !Array.isArray(config);
  if (!usable) {
    // Нечитаемый конфиг: сервер подниматься не должен, остальные ключи восстановить нечего.
    if (enabled) return { present: true, enabled: null, changed: false, error };
    await fs.writeFile(file, `${JSON.stringify({ enabled: false }, null, 2)}\n`);
    return { present: true, enabled: false, changed: true, error };
  }
  if (enabled || config.enabled !== true)
    return { present: true, enabled: config.enabled === true, changed: false, error };
  await fs.writeFile(file, `${JSON.stringify({ ...config, enabled: false }, null, 2)}\n`);
  return { present: true, enabled: false, changed: true, error };
}
