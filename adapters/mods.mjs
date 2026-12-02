/** Отбор стороны сборки задаётся закреплённым списком имён JAR; определять modId должен профиль отправителя. */
import fs from 'node:fs/promises';
import path from 'node:path';

export const mods = {
  validate(step, options) {
    if (
      !Array.isArray(options.remove) ||
      options.remove.some(
        (name) => typeof name !== 'string' || !name.endsWith('.jar') || /[/\\\0]/.test(name) || name.length > 255,
      )
    )
      throw new Error('mods.remove: массив имён JAR без путей');
  },
  async prepare({ game, output }, options) {
    const removed = [];
    for (const name of options.remove) {
      await fs.unlink(path.join(game, 'mods', name));
      removed.push(name);
    }
    await fs.writeFile(path.join(output, 'mods.json'), JSON.stringify({ removed }, null, 2) + '\n');
  },
};
