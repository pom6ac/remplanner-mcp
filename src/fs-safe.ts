import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { McpError } from "./errors.ts";
import { HOME_DIR } from "./config.ts";

// B4 (аудит 65): единая граница файловых операций — каталоги состояния 0700,
// файлы с планами/сессиями/бэкапами/рендерами 0600, запись атомарная
// (tmp в том же каталоге + rename), существующие широкие права чинятся chmod.

/** Права каталогов состояния (HOME_DIR и подкаталоги). */
export const PRIVATE_DIR_MODE = 0o700;
/** Права файлов с приватным содержимым (план, сессия, бэкап, кэш каталога, PNG). */
export const PRIVATE_FILE_MODE = 0o600;

/** Флаг O_NOFOLLOW, если платформа его поддерживает (на Windows отсутствует — 0). */
const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/** Владелец пути — текущий пользователь (на платформах без uid — true). */
export function ownedByCurrentUser(path: string): boolean {
  const uid = fsOwnerCalls.getuid();
  if (uid === undefined) return true;
  try {
    return statSync(path).uid === uid;
  } catch {
    return false;
  }
}

/**
 * Создать каталог (рекурсивно) и гарантировать 0700 — в том числе для существующего.
 * Ревью 164 m7: для подкаталога HOME_DIR (backups/cache/renders) чинится и сам
 * HOME_DIR — иначе каталог состояния остаётся широким, пока не записана сессия.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // mkdirSync не чинит права уже существующего каталога — chmod явно.
  chmodSync(dir, PRIVATE_DIR_MODE);
  if (dir !== HOME_DIR && dirname(dir) === HOME_DIR && ownedByCurrentUser(HOME_DIR)) {
    try {
      chmodSync(HOME_DIR, PRIVATE_DIR_MODE);
    } catch {
      // чинить нельзя (например, EPERM) — не мешаем работе самого подкаталога
    }
  }
}

/** Информация о пути через lstat (не следует symlink). Бросает ошибки fs как есть. */
export type PathStat = {
  /** путь — символическая ссылка */
  symlink: boolean;
  /** путь — обычный файл */
  regular: boolean;
  size: number;
  mode: number;
};

export function inspectPath(path: string): PathStat {
  const st = lstatSync(path);
  return { symlink: st.isSymbolicLink(), regular: st.isFile(), size: st.size, mode: st.mode };
}

/** Информация о пути с переходом по symlink (stat). Бросает ошибки fs как есть. */
export function inspectPathFollow(path: string): PathStat {
  const st = statSync(path);
  return { symlink: false, regular: st.isFile(), size: st.size, mode: st.mode };
}

/** Есть ли у файла/каталога права для group/other (шире приватных)? */
export function hasWideMode(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

/**
 * Точки инъекции сбоев для тестов (ревью 164 m10, 166 n3): ESM-namespace
 * node:fs/node:process не патчится, поэтому тесты подменяют реализации здесь.
 * Продовый код эти поля не трогает; по умолчанию — системные функции.
 */
export const fsWriteCalls: {
  openSync: typeof openSync;
  writeSync: typeof writeSync;
  renameSync: typeof renameSync;
  chmodSync: typeof chmodSync;
} = { openSync, writeSync, renameSync, chmodSync };

/** uid текущего процесса (undefined — платформа без uid); подменяется в тестах. */
export const fsOwnerCalls: { getuid: () => number | undefined } = {
  getuid: () => (process as { getuid?: () => number }).getuid?.call(process),
};

/**
 * Атомарная приватная запись: отказ при цели-symlink или не-обычном файле,
 * tmp в том же каталоге (0600) + rename, права конечного файла 0600 (в том
 * числе для перезаписанного файла с широкими правами). При сбое tmp удаляется.
 * Каталог должен существовать (внутренние — через ensurePrivateDir); запись в
 * несуществующий каталог не создаёт его, а отдаёт ошибку вызывающему.
 */
export function writePrivateFile(path: string, data: string | Buffer): void {
  const dir = dirname(path);
  // lstat-проверка вместо O_NOFOLLOW: отказ на symlink и не-обычную цель до записи.
  try {
    const st = inspectPath(path);
    if (st.symlink) {
      throw new McpError("INVALID_ARGUMENT", `путь назначения — символическая ссылка, запись отклонена: ${basename(path)}`);
    }
    if (!st.regular) {
      throw new McpError("INVALID_ARGUMENT", `путь назначения не является обычным файлом: ${basename(path)}`);
    }
  } catch (e) {
    if (e instanceof McpError) throw e;
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  // Ревью 164 m5: имя tmp с криптослучайной частью — не предсказать и не подставить.
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | null = null;
  let created = false;
  try {
    // Ревью 214 №3 (TOCTOU): O_NOFOLLOW|O_EXCL при создании tmp — подмена tmp
    // на ссылку между randomBytes и open даёт ELOOP/EEXIST, а не запись по ссылке.
    fd = fsWriteCalls.openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    created = true;
    let offset = 0;
    while (offset < buf.length) {
      offset += fsWriteCalls.writeSync(fd, buf, offset, buf.length - offset);
    }
    closeSync(fd);
    fd = null;
    // Ревью 443 follow-up: права завершаются на ВРЕМЕННОМ файле до rename —
    // после замены отказ уже не вернуть (файл заменён).
    fsWriteCalls.chmodSync(tmp, PRIVATE_FILE_MODE);
    fsWriteCalls.renameSync(tmp, path);
    // chmod по имени — только починка внешних изменений (например, внешний
    // chmod между rename и проверкой); права у файла уже 0600 от tmp, поэтому
    // сбой здесь НЕ возвращает отказ после состоявшейся замены (ревью 443).
    try {
      fsWriteCalls.chmodSync(path, PRIVATE_FILE_MODE);
    } catch { /* права уже выставлены на tmp до rename */ }
  } catch (e) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* уже закрыт */ }
    }
    // Ревью 164 m5: unlink только tmp, созданного этим вызовом, — чужой файл
    // с тем же именем (EEXIST) не удаляется.
    if (created) {
      try { unlinkSync(tmp); } catch { /* tmp уже удалён */ }
    }
    throw e;
  }
}

/** Имя tmp-файла writePrivateFile (для тестов атомарности: tmp не остаётся). */
export function tmpFilePrefix(name: string): string {
  return `.${name}.`;
}
