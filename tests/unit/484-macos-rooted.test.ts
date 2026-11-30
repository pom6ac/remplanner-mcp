// Этап 484: rooted-чтение album_check на платформе БЕЗ openat-эквивалента
// (macOS: /proc/self/fd переход по каталогам не поддерживает). Решение
// координатора: открытие ПЕРВЫМ (open O_RDONLY|O_NOFOLLOW), fstat — обычный
// файл в лимите размера, затем ПОСЛЕ открытия проверки принадлежности дереву
// корня: realpath(файла) внутри realpath(корня exports), lstat(realpath) — тот
// же (dev, ino), что fstat(fd), каждый компонент между корнем и файлом — не
// symlink (lstat); любое несовпадение или ошибка — fail-closed отказ, чтение
// из fd — только после всех проверок.
//
// Тесты исполняются на текущей платформе: на macOS ветка проходится по
// продовскому коду без имитации (кроме сценариев подмены — несовпадение ino и
// realpath вне корня имитируются на изолированном слое albumFileCalls, продовый
// код не меняется). Офлайн: синтетический файл, свой временный HOME через
// freshHome(), реальный ~/.remplanner-mcp не трогается. Запускаются только в
// составе npm test (unit-процессы tests/setup.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { albumFileCalls, openatAvailable, readAlbumFile } from "../../src/album/file.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { freshHome } from "./helpers/fresh-home.ts";

const PDF = Buffer.from("%PDF-1.4\n%этап 484\n", "latin1");

/** Свежий HOME с каталогом exports и файлом альбома внутри него. */
function withExports(files: Record<string, Buffer>): { home: string; cleanup: () => void } {
  const home = freshHome();
  mkdirSync(EXPORTS_DIR, { recursive: true });
  for (const [name, buf] of Object.entries(files)) {
    mkdirSync(join(EXPORTS_DIR, name, ".."), { recursive: true });
    writeFileSync(join(EXPORTS_DIR, name), buf);
  }
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("484 macOS: обычный файл в корне — читается (открытие первым, проверки после)", () => {
  if (openatAvailable()) return; // на Linux доверенный обход — другая ветка
  const { home, cleanup } = withExports({ "ok.pdf": PDF });
  try {
    const res = readAlbumFile(join(EXPORTS_DIR, "ok.pdf"), "ok.pdf", { rootDir: EXPORTS_DIR });
    assert.equal(res.buf.equals(PDF), true);
    assert.equal(res.revision.sha256.length, 64);
    assert.equal(res.revision.size_bytes, PDF.length);
  } finally {
    cleanup();
  }
});

test("484 macOS: обычный файл во вложенном каталоге корня — читается", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({ [join("nested", "album.pdf")]: PDF });
  try {
    const res = readAlbumFile(join(EXPORTS_DIR, "nested", "album.pdf"), "nested/album.pdf", { rootDir: EXPORTS_DIR });
    assert.equal(res.buf.equals(PDF), true);
  } finally {
    cleanup();
  }
});

test("484 macOS: symlink на файл вне корня — отказ", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({});
  try {
    // цель — существующий файл ВНЕ exports, но внутри своего временного HOME
    const outside = join(home, "outside.pdf");
    writeFileSync(outside, PDF);
    symlinkSync(outside, join(EXPORTS_DIR, "link.pdf"));
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "link.pdf"), "link.pdf", { rootDir: EXPORTS_DIR }),
      /символическ/,
    );
  } finally {
    cleanup();
  }
});

test("484 macOS: подмена родительского каталога на symlink — отказ", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({});
  try {
    // каталог ВНЕ exports (внутри временного HOME), на который указывает ссылка
    const outsideDir = join(home, "outside-dir");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "swap.pdf"), PDF);
    symlinkSync(outsideDir, join(EXPORTS_DIR, "sub"));
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "sub", "swap.pdf"), "sub/swap.pdf", { rootDir: EXPORTS_DIR }),
      /символическ/,
    );
  } finally {
    cleanup();
  }
});

test("484 macOS: несовпадение ino открытого дескриптора и lstat(realpath) — отказ (имитация)", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({ "ok.pdf": PDF });
  const realLstat = albumFileCalls.lstatSync;
  try {
    const realFile = realpathSync(join(EXPORTS_DIR, "ok.pdf"));
    // lstat файла возвращает чужой inode: сверка с fstat открытого дескриптора расходится
    albumFileCalls.lstatSync = ((p: string) => {
      const st = realLstat(p);
      if (p === realFile) {
        return { ...st, ino: Number(st.ino) + 1 } as typeof st;
      }
      return st;
    }) as typeof realLstat;
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "ok.pdf"), "ok.pdf", { rootDir: EXPORTS_DIR }),
      /файл подменён во время проверки/,
    );
  } finally {
    albumFileCalls.lstatSync = realLstat;
    cleanup();
  }
});

test("484 macOS: realpath файла вне корня — отказ (имитация подмены после открытия)", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({ "ok.pdf": PDF });
  const realRealpath = albumFileCalls.realpathSync;
  try {
    // подмена после открытия: open по имени внутри корня, realpath увёл файл наружу
    const fake = join(tmpdir(), "remplanner-484-fake-outside.pdf");
    const originalPath = join(EXPORTS_DIR, "ok.pdf");
    albumFileCalls.realpathSync = ((p: string) => {
      if (p === originalPath) return fake;
      return realRealpath(p);
    }) as typeof realRealpath;
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "ok.pdf"), "ok.pdf", { rootDir: EXPORTS_DIR }),
      /вне корня exports/,
    );
  } finally {
    albumFileCalls.realpathSync = realRealpath;
    cleanup();
  }
});

test("484 macOS: отказ после открытия (несовпадение ino) — дескриптор закрыт, баланс сохранён", () => {
  if (openatAvailable()) return;
  const { home, cleanup } = withExports({ "ok.pdf": PDF });
  const realLstat = albumFileCalls.lstatSync;
  const realClose = albumFileCalls.closeSync;
  const realOpen = albumFileCalls.openSync;
  let opened = 0;
  let closed = 0;
  try {
    const realFile = realpathSync(join(EXPORTS_DIR, "ok.pdf"));
    albumFileCalls.lstatSync = ((p: string) => {
      const st = realLstat(p);
      if (p === realFile) return { ...st, ino: Number(st.ino) + 1 } as typeof st;
      return st;
    }) as typeof realLstat;
    albumFileCalls.closeSync = ((fd: number) => {
      closed++;
      return realClose(fd);
    }) as typeof realClose;
    // считаем только открытия файла (проверка после открытия) — других открытий
    // в этой ветке нет
    albumFileCalls.openSync = ((...a: Parameters<typeof realOpen>) => {
      opened++;
      return realOpen(...a);
    }) as typeof realOpen;
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "ok.pdf"), "ok.pdf", { rootDir: EXPORTS_DIR }),
      /файл подменён во время проверки/,
    );
    assert.equal(opened, 1, "в macOS-ветке одно открытие — сам файл");
    assert.equal(closed, 1, "отказанный дескриптор закрыт в finally");
  } finally {
    albumFileCalls.openSync = realOpen;
    albumFileCalls.lstatSync = realLstat;
    albumFileCalls.closeSync = realClose;
    cleanup();
  }
});
