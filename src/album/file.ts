// Чтение файла альбома для проверки (этап 470, P2): те же гарды, что у чтения
// .plan (readPlanFile) — symlink, обычный файл, лимит размера, чтение через
// дескриптор с O_NOFOLLOW (TOCTOU). Ревизия файла — sha256, размер, mtime.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { inspectPath } from "../fs-safe.ts";
import { McpError } from "../errors.ts";
import { planFileError, shownPath } from "../paths-root.ts";

/** Лимит размера PDF-альбома (реальные альбомы ~0.5 МБ). */
export const MAX_ALBUM_BYTES = 50 * 1024 * 1024;

const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

export type AlbumFile = {
  buf: Buffer;
  revision: { sha256: string; size_bytes: number; modified_at: string };
};

/**
 * Прочитать PDF-альбом целиком. Путь уже проверен границей корня
 * (resolveRootedPath) вызывающей стороной; здесь — гарды самого файла.
 */
export function readAlbumFile(p: string, display?: string): AlbumFile {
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
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | O_NOFOLLOW);
  } catch (e) {
    throw planFileError(e, shown);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new McpError("INVALID_ARGUMENT", `путь не является обычным файлом: ${shown}`);
    }
    if (st.size > MAX_ALBUM_BYTES) {
      throw new McpError("INVALID_ARGUMENT", `файл слишком большой (${st.size} байт, лимит ${MAX_ALBUM_BYTES}): ${shown}`);
    }
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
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
  } finally {
    try {
      closeSync(fd);
    } catch {
      // дескриптор уже закрыт
    }
  }
}
