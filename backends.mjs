/** Установленные адаптеры входят в SHA256 дистрибутива runner; задание выбирает их по имени. */
import { jvmBackend } from './jvm.mjs';
import { minecraftServerBackend, minecraftClientBackend } from './minecraft-backends.mjs';
export const BACKENDS = Object.freeze({
  jvm: jvmBackend,
  'minecraft-server': minecraftServerBackend,
  'minecraft-client': minecraftClientBackend,
});
