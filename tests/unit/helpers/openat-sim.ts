// Этап 483 (ревью 482 №3): readAlbumFile с закреплённым корнем на платформе без
// /proc/self/fd (macOS) — fail-closed отказ. Чтобы тесты и дальше покрывали
// штатный открытый путь (Linux-обход от закреплённого дескриптора) и баланс
// дескрипторов в нём, обход имитируется на изолированном слое albumFileCalls:
// statSync подтверждает «/proc/self/fd», а открытия /proc/self/fd/<fd>/<хвост>
// транслируются в реальные пути по карте fd → каталог (наполняется на открытии
// каталога с O_DIRECTORY). Офлайн, продовый код не меняется.
import { constants as fsConstants, statSync as realStatSync } from "node:fs";
import { join } from "node:path";
import { albumFileCalls } from "../../../src/album/file.ts";

const O_DIRECTORY = (fsConstants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0;

type Restore = () => void;

/**
 * Включить имитацию /proc/self/fd на слое albumFileCalls. Возвращает restore —
 * ОБЯЗАТЕЛЬНО вызвать в finally (для async-тестов держать открытым на время
 * всего вызова: синхронная часть обработчика выполняется до первого await).
 */
export function applyOpenatSim(): Restore {
  const realOpen = albumFileCalls.openSync;
  const realClose = albumFileCalls.closeSync;
  const realStat = albumFileCalls.statSync;
  const fdDirs = new Map<number, string>();
  albumFileCalls.statSync = ((p: string) => {
    if (p === "/proc/self/fd") return { isDirectory: () => true } as unknown as ReturnType<typeof realStatSync>;
    return realStatSync(p);
  }) as typeof albumFileCalls.statSync;
  albumFileCalls.openSync = ((path: string, flags: number) => {
    const m = typeof path === "string" ? /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(path) : null;
    if (m) {
      const dir = fdDirs.get(Number(m[1]));
      if (dir === undefined) {
        const e = new Error("bad fd") as NodeJS.ErrnoException;
        e.code = "EBADF";
        throw e;
      }
      const real = join(dir, m[2]!);
      const fd = realOpen(real, flags);
      // промежуточные каталоги обхода тоже отображаются в реальные пути —
      // следующий шаг openat идёт уже от нового дескриптора
      if (flags & O_DIRECTORY) fdDirs.set(fd, real);
      return fd;
    }
    const fd = realOpen(path, flags);
    if (flags & O_DIRECTORY) fdDirs.set(fd, path);
    return fd;
  }) as typeof albumFileCalls.openSync;
  albumFileCalls.closeSync = ((fd: number) => {
    fdDirs.delete(fd);
    // realClose — захваченное на момент включения значение (счётчики тестов
    // продолжают наблюдать закрытия)
    return realClose(fd);
  }) as typeof albumFileCalls.closeSync;
  return () => {
    albumFileCalls.openSync = realOpen;
    albumFileCalls.closeSync = realClose;
    albumFileCalls.statSync = realStat;
    // синхронный вызов закрыл свои дескрипторы; остаток — страховка от утечки
    for (const fd of [...fdDirs.keys()]) {
      fdDirs.delete(fd);
      try {
        realClose(fd);
      } catch {
        // уже закрыт
      }
    }
  };
}

/** Синхронный вариант: имитация включена на время fn. */
export function withOpenatSim<T>(fn: () => T): T {
  const restore = applyOpenatSim();
  try {
    return fn();
  } finally {
    restore();
  }
}
