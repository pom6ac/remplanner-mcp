// Чтение файла альбома для проверки (этап 470, P2): те же гарды, что у чтения
// .plan (readPlanFile) — symlink, обычный файл, лимит размера, чтение через
// дескриптор с O_NOFOLLOW (TOCTOU). Ревизия файла — sha256, размер, mtime.
//
// Ревью 474 №3, ревизия 479 (этап 481): проверка корня и открытие связаны
// закреплёнными дескрипторами каталогов. Где платформа даёт openat-эквивалент
// (/proc/self/fd — Linux), файл открывается пошагово ОТНОСИТЕЛЬНО закреплённого
// дескриптора корня: подмена любого компонента (в том числе родительского
// каталога) на ссылку даёт ELOOP/ENOTDIR, а не чтение чужого файла. На прочих
// платформах (macOS /dev/fd переход по каталогам не поддерживает — проверено
// пробой 476) доверенного обхода от fd нет — этап 484: открытие идёт ПЕРВЫМ
// (open O_RDONLY|O_NOFOLLOW), а все проверки принадлежности дереву корня —
// ПОСЛЕ открытия, по факту открытого дескриптора: fstat — обычный файл в
// лимите размера; realpath(файла) лежит внутри realpath(корня exports);
// lstat(realpath) — тот же (dev, ino), что у fstat(fd); каждый компонент
// между корнем и файлом — не symlink (lstat). Повторный обход компонентов
// через lstat непосредственно перед открытием (symlink в ЛЮБОМ компоненте —
// отказ) сохранён. Любое несовпадение или ошибка на любом шаге — fail-closed
// отказ, чтение из fd — только после всех проверок. Окно между проверками и
// открытием закрывается сверкой ПОСЛЕ открытия: подмена родительского
// каталога на ссылку видна в realpath (увёл бы за корень), подмена самого
// файла — в расхождении (dev, ino) открытого дескриптора и lstat(realpath).
//
// Утечка дескрипторов (ревью 479): каждый fd попадает под защиту finally с
// момента приобретения — отказ на любом шаге (открытие каталога, файла,
// сверка inode, чтение) закрывает всё приобретённое к этому моменту. Баланс
// открытий/закрытий закреплён тестами через точку инъекции albumFileCalls.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inspectPath } from "../fs-safe.ts";
import { McpError } from "../errors.ts";
import { planFileError, shownPath } from "../paths-root.ts";

/** Лимит размера PDF-альбома (реальные альбомы ~0.5 МБ). */
export const MAX_ALBUM_BYTES = 50 * 1024 * 1024;

const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const O_DIRECTORY = (constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0;

/**
 * Точки инъекции для тестов (этап 481: баланс дескрипторов и отказы между
 * шагами на изолированном слое файловых операций — ревью 479 №3; этап 484:
 * имитация несовпадения inode и realpath вне корня в macOS-ветке). Продовый
 * код поле не трогает; по умолчанию — системные функции. statSync используется
 * проверкой /proc/self/fd (этап 483: тесты имитируют Linux-обход на macOS).
 */
export const albumFileCalls = {
  openSync,
  closeSync,
  lstatSync,
  fstatSync,
  readSync,
  statSync,
  realpathSync,
};

export type AlbumFile = {
  buf: Buffer;
  revision: { sha256: string; size_bytes: number; modified_at: string };
};

export type AlbumReadOptions = {
  /** realpath корня (exports) от resolveRootedPath — для openat-обхода от корня. */
  rootDir?: string;
};

/** Есть ли /proc/self/fd — открытие путей относительно дескриптора каталога. */
function procFdAvailable(): boolean {
  try {
    return albumFileCalls.statSync("/proc/self/fd").isDirectory();
  } catch {
    return false;
  }
}

/** Доступен ли доверенный обход каталогов от дескриптора (для тестов и сообщений). */
export function openatAvailable(): boolean {
  return procFdAvailable();
}

type Identity = { dev: number; ino: number };
const sameId = (a: Identity, b: Identity): boolean => a.dev === b.dev && a.ino === b.ino;

/** Закрыть дескриптор молча (уже закрыт — не ошибка для баланса). */
function closeQuiet(fd: number): void {
  try {
    albumFileCalls.closeSync(fd);
  } catch {
    // дескриптор уже закрыт
  }
}

/**
 * Прочитать PDF-альбом целиком. Путь уже проверен границей корня
 * (resolveRootedPath) вызывающей стороной; здесь — гарды самого файла и
 * связка открытия с деревом корня (ревью 474 №3).
 */
export function readAlbumFile(p: string, display?: string, opts: AlbumReadOptions = {}): AlbumFile {
  const shown = display ?? shownPath(p);
  let stat;
  try {
    stat = inspectPath(p);
  } catch (e) {
    throw planFileError(e, shown);
  }
  if (stat.symlink) {
    throw new McpError("INVALID_ARGUMENT", `файл является символической ссылкой, проверка отклонена: ${shown}`);
  }
  if (!stat.regular) {
    throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
  }
  if (stat.size > MAX_ALBUM_BYTES) {
    throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${stat.size} байт, лимит ${MAX_ALBUM_BYTES}): ${shown}`);
  }

  const useOpenat = opts.rootDir !== undefined && procFdAvailable();
  // повторный обход хвоста пути непосредственно перед открытием (обе ветки):
  // окно между resolveRootedPath и чтением закрывается — подмена компонента на
  // symlink видна здесь
  const tailComps = opts.rootDir !== undefined
    ? relative(opts.rootDir, resolve(p)).split(sep)
    : [basename(p)];
  if (tailComps.every((c) => c === "" || c === ".")) {
    throw new McpError("INVALID_ARGUMENT", `путь указывает на каталог, а не файл: ${shown}`);
  }
  const stFile0 = verifyTail(opts.rootDir ?? dirname(p), tailComps, shown);

  // каждый fd под защитой с момента приобретения (ревью 479: утечка дескрипторов
  // при отказе чтения): отказ на любом шаге закрывает всё приобретённое
  let fdDir: number | null = null;
  let fd: number | null = null;
  try {
    if (useOpenat) {
      // openat-обход от закреплённого корня: подмена любого компонента — ELOOP
      fdDir = openDirChecked(opts.rootDir!, shown);
      fd = openFromDir(fdDir, tailComps, shown);
    } else if (opts.rootDir !== undefined) {
      // платформа без openat-эквивалента (macOS, этап 484): открытие ПЕРВЫМ
      // (O_RDONLY|O_NOFOLLOW), все проверки принадлежности дереву корня —
      // ПОСЛЕ открытия, по факту открытого дескриптора; чтение из fd — только
      // когда все проверки прошли. Ошибка любого шага (realpath, lstat) уходит
      // в общий catch как отказ (fail-closed)
      fd = openFileChecked(p, shown);
      const stFd = albumFileCalls.fstatSync(fd);
      if (!stFd.isFile()) {
        throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
      }
      if (stFd.size > MAX_ALBUM_BYTES) {
        throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${stFd.size} байт, лимит ${MAX_ALBUM_BYTES}): ${shown}`);
      }
      const realFile = albumFileCalls.realpathSync(p);
      const realRoot = albumFileCalls.realpathSync(opts.rootDir);
      const rel = relative(realRoot, realFile);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new McpError("INVALID_ARGUMENT", `файл вне корня exports, проверка отклонена: ${shown}`);
      }
      const stReal = albumFileCalls.lstatSync(realFile);
      if (!sameId({ dev: stReal.dev, ino: stReal.ino }, { dev: stFd.dev, ino: stFd.ino })) {
        throw new McpError("INVALID_ARGUMENT", `файл подменён во время проверки, чтение отклонено: ${shown}`);
      }
      // каждый компонент между корнем и файлом — не symlink (lstat); финальный
      // компонент уже сверен выше (lstat(realpath) против fstat(fd))
      let cur = realRoot;
      for (const part of rel.split(sep).slice(0, -1)) {
        cur = join(cur, part);
        if (albumFileCalls.lstatSync(cur).isSymbolicLink()) {
          throw new McpError("INVALID_ARGUMENT", `путь содержит символическую ссылку, проверка отклонена: ${shown}`);
        }
      }
    } else {
      // доверенного обхода от fd нет (macOS) — fail-closed: подмена файла ИЛИ
      // родителя между проверкой и открытием даёт расхождение (dev, ino), а
      // исчезновение хвоста после inspectPath — отказ без попытки чтения
      // (сравнивать inode не с чем — ревью 479 №3)
      const dirPath = dirname(p);
      fdDir = openDirChecked(dirPath, shown);
      if (!sameId(albumFileCalls.fstatSync(fdDir), lstatId(dirPath))) {
        throw new McpError("INVALID_ARGUMENT", `каталог файла подменён во время проверки, чтение отклонено: ${shown}`);
      }
      if (stFile0 === null) {
        throw new McpError("INVALID_ARGUMENT", `компонент пути исчез во время проверки, чтение отклонено: ${shown}`);
      }
      fd = albumFileCalls.openSync(p, constants.O_RDONLY | O_NOFOLLOW);
      if (!sameId(albumFileCalls.fstatSync(fd), stFile0)) {
        throw new McpError("INVALID_ARGUMENT", `файл подменён во время проверки, чтение отклонено: ${shown}`);
      }
    }
    return readIntoAlbum(fd, shown);
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, shown);
  } finally {
    if (fd !== null) closeQuiet(fd);
    if (fdDir !== null) closeQuiet(fdDir);
  }
}

/** Чтение открытого файла с гардины обычного файла, лимита размера и ревизии. */
function readIntoAlbum(fd: number, shown: string): AlbumFile {
  try {
    const st = albumFileCalls.fstatSync(fd);
    if (!st.isFile()) {
      throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
    }
    // жёсткая ссылка может указывать на файл вне дерева exports того же пользователя
    if (st.nlink > 1) {
      throw new McpError("INVALID_ARGUMENT", `файл имеет несколько жёстких ссылок (${st.nlink}), проверка отклонена: ${shown}`);
    }
    if (st.size > MAX_ALBUM_BYTES) {
      throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${st.size} байт, лимит ${MAX_ALBUM_BYTES}): ${shown}`);
    }
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = albumFileCalls.readSync(fd, buf, read, st.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    if (read !== st.size) {
      throw new McpError("INVALID_ARGUMENT", `файл изменился или не дочитан (${read} из ${st.size} байт): ${shown}`);
    }
    return {
      buf,
      revision: {
        sha256: createHash("sha256").update(buf).digest("hex"),
        size_bytes: st.size,
        modified_at: new Date(st.mtimeMs).toISOString(),
      },
    };
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, shown);
  }
}

/** lstat файла для сверки inode (используется только на ветке без openat). */
function lstatId(p: string): Identity {
  const st = albumFileCalls.lstatSync(p);
  return { dev: st.dev, ino: st.ino };
}

/** Открыть каталог с проверкой, что это каталог (O_DIRECTORY|O_NOFOLLOW). */
function openDirChecked(dir: string, shown: string): number {
  try {
    return albumFileCalls.openSync(dir, constants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
  } catch (e) {
    throw openatError(e, shown);
  }
}

/** Открыть файл только без прохода по symlink (O_RDONLY|O_NOFOLLOW) — первый
 * шаг macOS-схемы 484: проверки принадлежности корню идут после открытия. */
function openFileChecked(p: string, shown: string): number {
  try {
    return albumFileCalls.openSync(p, constants.O_RDONLY | O_NOFOLLOW);
  } catch (e) {
    throw openatError(e, shown);
  }
}

/** ELOOP/ENOTDIR при закреплённом открытии — подмена компонента на symlink:
 * понятный отказ (на macOS O_NOFOLLOW даёт ENOTDIR, а не ELOOP). */
function openatError(e: unknown, shown: string): McpError {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ELOOP" || code === "ENOTDIR") {
    return new McpError("INVALID_ARGUMENT", `путь содержит символическую ссылку, проверка отклонена: ${shown}`);
  }
  return planFileError(e, shown);
}

/**
 * Открыть файл пошаговым обходом компонентов относительно закреплённого
 * дескриптора корня (openat-эквивалент, /proc/self/fd): подмена любого
 * компонента на ссылку даёт ELOOP (O_NOFOLLOW на каждом шаге), а не чтение
 * снаружи дерева.
 */
function openFromDir(fdRoot: number, comps: string[], shown: string): number {
  if (comps.length === 0 || comps[comps.length - 1] === "") {
    throw new McpError("INVALID_ARGUMENT", `путь указывает на каталог, а не файл: ${shown}`);
  }
  let cur = fdRoot;
  try {
    for (const [i, comp] of comps.entries()) {
      const last = i === comps.length - 1;
      const flags = last ? constants.O_RDONLY | O_NOFOLLOW : constants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY;
      const next = albumFileCalls.openSync(`/proc/self/fd/${cur}/${comp}`, flags);
      if (cur !== fdRoot) albumFileCalls.closeSync(cur);
      cur = next;
    }
    return cur;
  } catch (e) {
    if (cur !== fdRoot) {
      try {
        albumFileCalls.closeSync(cur);
      } catch {
        // уже закрыт
      }
    }
    throw openatError(e, shown);
  }
}

/**
 * Повторный обход хвоста пути ПОД доверенной базой (realpath корня от
 * resolveRootedPath; без rootDir — родительский каталог): symlink в любом
 * компоненте хвоста — отказ. Префикс до базы не проверяется: /var, /tmp и
 * прочие системные ссылки — норма (проверка компонентов под корнем — в
 * resolveRootedPath). Возвращает (dev, ino) файла для сверки с открытым
 * дескриптором, null — файл не существует.
 */
function verifyTail(base: string, comps: string[], shown: string): Identity | null {
  let cur = base;
  for (const part of comps) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new McpError("INVALID_ARGUMENT", `путь выходит за доверенную базу, проверка отклонена: ${shown}`);
    }
    cur = join(cur, part);
    let st;
    try {
      st = albumFileCalls.lstatSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // хвост не существует — ошибку даст само открытие (ENOENT → «файл не найден»)
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw planFileError(e, shown);
    }
    if (st.isSymbolicLink()) {
      throw new McpError("INVALID_ARGUMENT", `путь содержит символическую ссылку, проверка отклонена: ${shown}`);
    }
  }
  if (cur === base) return null;
  const st = albumFileCalls.lstatSync(cur);
  return { dev: st.dev, ino: st.ino };
}
