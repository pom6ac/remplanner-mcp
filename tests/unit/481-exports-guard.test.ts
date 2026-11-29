// Этап 481 (ревью 479): тест-сторож exports и проверки №1, №3, №4, №8.
//
// Тест-сторож (раздел «Тест-сторож» ревью .orca-reports/479-rereview-p2.md):
// в отдельном временном HOME заранее созданы два PDF с разным содержимым,
// вложенный каталог и файл иного типа; снят снимок относительных имён, хешей,
// режимов и dev/ino каталогов. album_check вызывается для существующего,
// отсутствующего и повреждённого PDF, после чего снимок сверяется. Отдельно
// публикуется экспорт под новым именем и при ошибке записи — соседи целы.
// Чтение при отсутствующем exports — второй свежий HOME.
//
// №1 — бюджеты: несжатые и все обработанные потоки до выделений, текстовый
//      бюджет до наращивания строки, глобальный лимит CMap, положительный
//      дедлайн и прерываемый исполнитель (воркер);
// №3 — fail-closed на macOS: исчезновение компонента/подмена файла — отказ,
//      а не пропуск сравнения inode; баланс дескрипторов при отказе каждого шага;
// №4 — ширина кода из Encoding /Identity-H и кодового пространства CMap,
//      код вне карты — неопределённость, даже печатный ASCII;
// №8 — air_curtain — прибор климата (эталон UI ui-ref-climate-air_curtain.json),
//      а не мебель по подстроке curtain.
// Офлайн: синтетические PDF и модели, без сети и аккаунта.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractPdfText, extractPdfTextInterruptible } from "../../src/album/pdf.ts";
import { checkAlbum } from "../../src/album/check.ts";
import { albumFileCalls, readAlbumFile } from "../../src/album/file.ts";
import { albumTools } from "../../src/server/tools-album.ts";
import { publishExport, resolveExportPath, type ExportPrepared } from "../../src/export.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { fsWriteCalls } from "../../src/fs-safe.ts";
import { freshHome } from "./helpers/fresh-home.ts";
import { applyOpenatSim, withOpenatSim } from "./helpers/openat-sim.ts";
import type { CompactModel } from "../../src/model/compact.ts";
import type { AlbumCheckReport, FileRevisionBase } from "../../src/album/types.ts";

// ---------------------------------------------------------------- PDF-билдер

/** Синтетический PDF (jsPDF-подобный): шрифт-подмножество с ToUnicode CMap. */
function buildAlbum(pages: Array<{ shows: string[] }>): Buffer {
  const chars = new Set<string>();
  for (const p of pages) for (const t of p.shows) for (const ch of t) chars.add(ch);
  const list = [...chars].sort();
  const base = 0x100;
  const encode = (t: string): number[] => {
    const out: number[] = [];
    for (const ch of t) {
      const code = base + list.indexOf(ch);
      out.push(code >> 8, code & 0xff);
    }
    return out;
  };
  const esc = (t: string): string =>
    encode(t).map((b) => (b === 0x28 || b === 0x29 || b === 0x5c) ? `\\${String.fromCharCode(b)}` : String.fromCharCode(b)).join("");
  const utf16hex = (s: string): string =>
    [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  const fontNum = 5 + 2 * pages.length;
  const cmapNum = fontNum + 1;
  const bfchar = list.map((c, i) => `<${(base + i).toString(16).padStart(4, "0")}> <${utf16hex(c)}>`).join("\n");
  const cmapText = `beginbfchar\n${bfchar}\nendbfchar`;
  const objects: Buffer[] = [];
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, `<</Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length}>>`));
  for (const [i, page] of pages.entries()) {
    const bytes: number[] = [];
    for (const t of page.shows) bytes.push(...[...`BT /F1 12 Tf 1 0 0 1 50 800 Tm (${esc(t)})Tj ET\n`].map((c) => c.charCodeAt(0)));
    objects.push(body(3 + 2 * i, `<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${4 + 2 * i} 0 R>>`));
    objects.push(Buffer.concat([
      Buffer.from(`${4 + 2 * i} 0 obj\n<</Length ${bytes.length}>>\nstream\n`, "latin1"),
      Buffer.from(bytes),
      Buffer.from("endstream\nendobj\n", "latin1"),
    ]));
  }
  objects.push(body(fontNum, `<</Type /Font /Subtype /TrueType /BaseFont /ABCDEF+TestFont /ToUnicode ${cmapNum} 0 R>>`));
  objects.push(body(cmapNum, `<</Length ${cmapText.length}>>\nstream\n${cmapText}\nendstream`));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const startxref = size;
  const tail = Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size ${objects.length + 1} /Root 1 0 R>>\nstartxref\n${startxref}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

/** PDF с одной страницей и заданным сырым потоком содержимого (для фильтров). */
function rawStreamPdf(stream: Buffer, dict: string): Buffer {
  const objects: Buffer[] = [];
  objects.push(Buffer.from("1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n", "latin1"));
  objects.push(Buffer.from("2 0 obj\n<</Type /Pages /Kids [3 0 R] /Count 1>>\nendobj\n", "latin1"));
  objects.push(Buffer.from("3 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Contents 4 0 R>>\nendobj\n", "latin1"));
  objects.push(Buffer.concat([
    Buffer.from(`4 0 obj\n${dict}\nstream\n`, "latin1"),
    stream,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const tail = Buffer.from(
    `xref\n0 5\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 5 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

/** PDF с заданным словарём шрифта и текстом CMap (для проверок №4). */
function customFontPdf(fontDict: string, cmapText: string, contentOps: string): Buffer {
  const bytes = Buffer.from(`BT /F1 12 Tf ${contentOps} ET\n`, "latin1");
  const objects: Buffer[] = [];
  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, "<</Type /Pages /Kids [3 0 R] /Count 1>>"));
  objects.push(body(3, "<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R>>"));
  objects.push(Buffer.concat([
    Buffer.from("4 0 obj\n<</Length " + bytes.length + ">>\nstream\n", "latin1"),
    bytes,
    Buffer.from("endstream\nendobj\n", "latin1"),
  ]));
  objects.push(body(5, fontDict));
  objects.push(Buffer.concat([
    Buffer.from("6 0 obj\n<</Length " + Buffer.byteLength(cmapText, "latin1") + ">>\nstream\n", "latin1"),
    Buffer.from(cmapText, "latin1"),
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const tail = Buffer.from(
    `xref\n0 7\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 7 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

// ---------------------------------------------------------------- модель

function syntheticModel(items: Array<{ site_id: string; name: string }>): CompactModel {
  const item = (site_id: string, name: string): CompactModel["items"][number] => ({
    id: site_id, site_id, name, x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0,
  });
  return {
    walls: [{ id: "W1", site_id: "w1", from: [0, 0], to: [4000, 0], len_mm: 4000, len_inner_mm: 4000, thickness_mm: 200, plan: "a", material: "a_block", openings: [] }],
    rooms: [],
    items: items.map((it) => item(it.site_id, it.name)),
    pillars: [], rigels: [], gas_lines: [],
    pipes: [], terrace_borders: [], territory_borders: [], level_holes: [], zone_delimiters: [], ceiling_rigels: [],
    led_strips: [], stripes_light: [], line_strips: [], cables: [], cables_socket: [], cables_warm_floor: [],
    cables_conditioner: [], shields: [], warm_floors: [], pipes_warm_floor: [], pipes_conditioner: [],
    pipes_heat: [], pipes_ventilation: [], custom_plans: [], freelines: [], thick_lines: [], free_figures: [],
    pictures: [], wall_moldings: [], wall_niches: [], total_height_mm: 2700,
  } as unknown as CompactModel;
}

const fileBase = (buf: Buffer): FileRevisionBase =>
  ({ path: "test.pdf", sha256: "ab".repeat(32), size_bytes: buf.length, modified_at: "2026-11-30T10:00:00.000Z" });

const sheet = (rep: AlbumCheckReport, key: string): AlbumCheckReport["sheets"][number] => {
  const r = rep.sheets.find((x) => x.key === key);
  assert.ok(r, `нет строки листа ${key}`);
  return r;
};

// ---------------------------------------------------------------- снимок

type FileSnap = { sha256: string; mode: number };
type DirSnap = { dev: number; ino: number; mode: number };
type Snapshot = { files: Map<string, FileSnap>; dirs: Map<string, DirSnap> };

function snapshot(root: string): Snapshot {
  const files = new Map<string, FileSnap>();
  const dirs = new Map<string, DirSnap>();
  const walk = (rel: string): void => {
    const abs = rel === "" ? root : join(root, rel);
    const st = statSync(abs);
    if (st.isDirectory()) {
      dirs.set(rel, { dev: st.dev, ino: st.ino, mode: st.mode & 0o777 });
      for (const name of readdirSync(abs)) walk(rel === "" ? name : join(rel, name));
    } else {
      files.set(rel, {
        sha256: createHash("sha256").update(readFileSync(abs)).digest("hex"),
        mode: st.mode & 0o777,
      });
    }
  };
  walk("");
  return { files, dirs };
}

function assertSnapshotKept(before: Snapshot, after: Snapshot, extraFiles: string[] = []): void {
  assert.equal(after.files.size, before.files.size + extraFiles.length, "число файлов изменилось");
  for (const [name, s] of before.files) {
    const a = after.files.get(name);
    assert.ok(a, `файл пропал: ${name}`);
    assert.equal(a.sha256, s.sha256, `содержимое изменилось: ${name}`);
    assert.equal(a.mode, s.mode, `режим изменился: ${name}`);
  }
  for (const [name, s] of before.dirs) {
    const a = after.dirs.get(name);
    assert.ok(a, `каталог пропал: ${name}`);
    assert.equal(a.dev, s.dev, `dev изменился: ${name || "exports"}`);
    assert.equal(a.ino, s.ino, `ino изменился (каталог пересоздан): ${name || "exports"}`);
    assert.equal(a.mode, s.mode, `режим каталога изменился: ${name || "exports"}`);
  }
  for (const name of extraFiles) assert.ok(after.files.has(name), `нового файла нет: ${name}`);
}

/** Наполнить exports сторожевым набором и вернуть снимок. */
function guardedExports(): Snapshot {
  mkdirSync(EXPORTS_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(join(EXPORTS_DIR, "arch"));
  writeFileSync(join(EXPORTS_DIR, "album-main.pdf"), buildAlbum([{ shows: ["Лист 1", "Исходный план", "310", "H=270"] }]));
  writeFileSync(join(EXPORTS_DIR, "arch", "album-extra.pdf"), buildAlbum([{ shows: ["Лист 1", "Мебель"] }]));
  writeFileSync(join(EXPORTS_DIR, "notes.txt"), "файл иного типа — не экспорт");
  writeFileSync(join(EXPORTS_DIR, "broken.pdf"), Buffer.from("%PDF-1.4\nбитый"));
  return snapshot(EXPORTS_DIR);
}

// ---------------------------------------------------------------- сторож

const fixtureModel = (): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json"), "utf8"));

test("481 сторож: album_check (есть / нет / повреждён) оставляет exports в точности прежним", async () => {
  const handler = albumTools()["album_check"]!.handler;
  const home = freshHome();
  // этап 483: rooted-чтение — через имитацию /proc/self/fd (ревью 482 №3)
  const restoreSim = applyOpenatSim();
  try {
    const before = guardedExports();
    // существующий PDF — успешная проверка
    const okRes = await handler({ path: "album-main.pdf", model: fixtureModel() });
    assert.ok(!okRes.isError);
    // отсутствующий — ошибка
    const missing = await handler({ path: "missing.pdf", model: fixtureModel() });
    assert.ok(missing.isError);
    assert.match((missing.content![0] as { text: string }).text, /файл не найден/);
    // повреждённый — ошибка, а не отчёт
    const broken = await handler({ path: "broken.pdf", model: fixtureModel() });
    assert.ok(broken.isError);
    assert.match((broken.content![0] as { text: string }).text, /страницы не найдены/);
    // снимок совпал: имена, хеши, режимы, dev/ino каталогов
    assertSnapshotKept(before, snapshot(EXPORTS_DIR));
  } finally {
    restoreSim();
    rmSync(home, { recursive: true, force: true });
  }
});

test("481 сторож: публикация под новым именем сохраняет соседей; при ошибке записи tmp не остаётся", () => {
  const home = freshHome();
  try {
    const before = guardedExports();
    // публикация экспорта под НОВЫМ именем
    const dest = resolveExportPath("album-new.pdf", "pdf", "obj-481");
    const prepared: ExportPrepared = {
      dest,
      buffer: buildAlbum([{ shows: ["Лист 1", "Водоснабжение"] }]),
      pages: null,
      sheets: ["water"],
      suggested_filename: "album-new.pdf",
    };
    const res = publishExport(prepared);
    assert.equal(res.bytes, prepared.buffer.length);
    const after = snapshot(EXPORTS_DIR);
    assertSnapshotKept(before, after, ["album-new.pdf"]);

    // публикация при ошибке записи: отказ, tmp удалён, соседи целы
    const realWrite = fsWriteCalls.writeSync;
    fsWriteCalls.writeSync = (() => {
      throw new Error("диск переполнен");
    }) as typeof realWrite;
    try {
      const dest2 = resolveExportPath("album-fail.pdf", "pdf", "obj-481");
      assert.throws(
        () => publishExport({ ...prepared, dest: dest2 }),
        /диск переполнен/,
      );
    } finally {
      fsWriteCalls.writeSync = realWrite;
    }
    assertSnapshotKept(after, snapshot(EXPORTS_DIR));
    assert.ok(!existsSync(join(EXPORTS_DIR, "album-fail.pdf")), "файл ошибки записи не появился");
    assert.deepEqual(readdirSync(EXPORTS_DIR).filter((f) => f.includes(".tmp")), [], "tmp не остался");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("481 сторож: чтение при отсутствующем exports (второй свежий HOME) — отказ, каталог не создан", () => {
  const home = freshHome(); // второй свежий HOME
  try {
    assert.ok(!existsSync(EXPORTS_DIR), "свежий HOME без exports");
    assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "album.pdf")), /файл не найден/);
    assert.ok(!existsSync(EXPORTS_DIR), "чтение создало exports");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- №3: fail-closed и баланс fd

test("481 №3: файл исчез после проверки — отказ чтения, а не пропуск сравнения inode", () => {
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "gone.pdf"), buildAlbum([{ shows: ["Лист 1"] }]));
    const realLstat = albumFileCalls.lstatSync;
    // inspectPath идёт через fs-safe (не через инъекцию) и видит файл; verifyTail
    // использует albumFileCalls.lstatSync — подменяем исчезновение ровно там
    albumFileCalls.lstatSync = ((p: string) => {
      if (String(p).endsWith("gone.pdf")) {
        const e = new Error("нет") as NodeJS.ErrnoException;
        e.code = "ENOENT";
        throw e;
      }
      return realLstat(p);
    }) as typeof realLstat;
    try {
      assert.throws(
        () => readAlbumFile(join(EXPORTS_DIR, "gone.pdf")),
        /исчез во время проверки/,
      );
    } finally {
      albumFileCalls.lstatSync = realLstat;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("481 №3: баланс дескрипторов при успехе и при отказе каждого шага (изолированный слой)", () => {
  const home = freshHome();
  const realOpen = albumFileCalls.openSync;
  const realClose = albumFileCalls.closeSync;
  const realFstat = albumFileCalls.fstatSync;
  const realRead = albumFileCalls.readSync;
  let opened = 0;
  let closed = 0;
  try {
    albumFileCalls.openSync = ((...a: Parameters<typeof realOpen>) => {
      opened++;
      return realOpen(...a);
    }) as typeof realOpen;
    albumFileCalls.closeSync = ((fd: number) => {
      closed++;
      return realClose(fd);
    }) as typeof realClose;
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "ok.pdf"), buildAlbum([{ shows: ["Лист 1", "Мебель"] }]));

    // успех: каталог + файл, оба закрыты
    readAlbumFile(join(EXPORTS_DIR, "ok.pdf"));
    assert.equal(opened, 2);
    assert.equal(opened, closed, "успех: баланс открытий/закрытий");

    // отказ чтения (readSync бросает): оба дескриптора закрыты
    opened = 0;
    closed = 0;
    albumFileCalls.readSync = (() => {
      throw new Error("сбой чтения");
    }) as typeof realRead;
    try {
      assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "ok.pdf")), /сбой чтения/);
    } finally {
      albumFileCalls.readSync = realRead;
    }
    assert.equal(opened, 2, "каталог и файл были открыты");
    assert.equal(opened, closed, "отказ чтения: баланс открытий/закрытий");

    // подмена файла между проверкой и открытием (fstatSync отдаёт чужой inode):
    // отказ и баланс
    opened = 0;
    closed = 0;
    let call = 0;
    albumFileCalls.fstatSync = ((fd: number) => {
      call++;
      if (call === 2) {
        // второй вызов — сверка файла: чужой (dev, ino)
        return { ...realFstat(fd), dev: 999999, ino: 999999 };
      }
      return realFstat(fd);
    }) as typeof realFstat;
    try {
      assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "ok.pdf")), /подменён/);
    } finally {
      albumFileCalls.fstatSync = realFstat;
    }
    assert.equal(opened, closed, "отказ сверки inode: баланс открытий/закрытий");
  } finally {
    albumFileCalls.openSync = realOpen;
    albumFileCalls.closeSync = realClose;
    albumFileCalls.fstatSync = realFstat;
    albumFileCalls.readSync = realRead;
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- №1: бюджеты

test("481 №1: положительный дедлайн прерывает разбор (tick на границе объектов)", () => {
  const parts: string[] = ["%PDF-1.4\n"];
  for (let i = 1; i <= 200_000; i++) parts.push(`${i} 0 obj\nendobj\n`);
  const buf = Buffer.from(parts.join(""), "latin1");
  assert.throws(() => extractPdfText(buf, { deadlineMs: 10 }), /дедлайн/);
});

test("481 №1: прерываемый исполнитель — текст на выходе, отказ по дедлайну 0", async () => {
  const buf = buildAlbum([{ shows: ["Лист 1", "Мебель"] }]);
  const pdf = await extractPdfTextInterruptible(buf);
  assert.equal(pdf.pages.length, 1);
  assert.deepEqual(pdf.pages[0]!.pieces, ["Лист 1", "Мебель"]);
  await assert.rejects(() => extractPdfTextInterruptible(buf, { deadlineMs: 0 }), /дедлайн/);
});

test("481 №1: неподдерживаемый фильтр и массив фильтров — неизвестность, сырые байты не текст", () => {
  const garbage = Buffer.from("это не deflate, просто байты", "latin1");
  const dct = rawStreamPdf(garbage, `<</Length ${garbage.length} /Filter /DCTDecode>>`);
  const pdf1 = extractPdfText(dct);
  assert.ok(pdf1.pages[0]!.decode_errors > 0, "нет отметки неподдерживаемого фильтра");
  assert.equal(pdf1.pages[0]!.pieces.length, 0, "сырые байты прочитаны как текст");
  const arr = rawStreamPdf(garbage, `<</Length ${garbage.length} /Filter [/ASCII85Decode /FlateDecode]>>`);
  const pdf2 = extractPdfText(arr);
  assert.ok(pdf2.pages[0]!.decode_errors > 0, "нет отметки массива фильтров");
  assert.equal(pdf2.pages[0]!.pieces.length, 0, "сырые байты прочитаны как текст");
});

test("481 №1: несжатые потоки учитываются в суммарном бюджете до выделений", () => {
  const phrase = "Альбом чертежей с длинной строкой ";
  const buf = buildAlbum([
    { shows: [phrase.repeat(25)] },
    { shows: [phrase.repeat(25)] },
  ]);
  // содержимое страниц не сжато: ~25×33×2 символа > 1000 байт на обе страницы
  assert.throws(() => extractPdfText(buf, { maxTotalStreamBytes: 1000 }), /суммарный объём обработанных потоков/);
  // каждый поток по отдельности в лимите — разбор проходит
  const pdf = extractPdfText(buf, { maxTotalStreamBytes: 4000 });
  assert.equal(pdf.pages.length, 2);
});

test("481 №1: лимит записей CMap — суммарный по документу (повторные карты шрифтов)", () => {
  // два объекта-шрифта ссылаются на ОДИН поток ToUnicode (2 записи): суммарно 4
  const cmapText = "beginbfchar\n<0001> <0041>\n<0002> <0042>\nendbfchar";
  const bytes = Buffer.from("BT /F1 12 Tf <0001> Tj /F2 12 Tf <0002> Tj ET\n", "latin1");
  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  const objects: Buffer[] = [
    body(1, "<</Type /Catalog /Pages 2 0 R>>"),
    body(2, "<</Type /Pages /Kids [3 0 R] /Count 1>>"),
    body(3, "<</Type /Page /Parent 2 0 R /MediaBox [0 0 800 600] /Resources << /Font << /F1 5 0 R /F2 7 0 R >> >> /Contents 4 0 R>>"),
    Buffer.concat([
      Buffer.from("4 0 obj\n<</Length " + bytes.length + ">>\nstream\n", "latin1"),
      bytes,
      Buffer.from("endstream\nendobj\n", "latin1"),
    ]),
    body(5, "<</Type /Font /Subtype /TrueType /BaseFont /AAAAAA+F1 /ToUnicode 6 0 R>>"),
    Buffer.concat([
      Buffer.from("6 0 obj\n<</Length " + Buffer.byteLength(cmapText, "latin1") + ">>\nstream\n", "latin1"),
      Buffer.from(cmapText, "latin1"),
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]),
    body(7, "<</Type /Font /Subtype /TrueType /BaseFont /AAAAAA+F2 /ToUnicode 6 0 R>>"),
  ];
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const tail = Buffer.from(
    `xref\n0 8\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 8 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  const buf = Buffer.concat([head, ...objects, tail]);
  // лимит 3 < 2+2 записей двух карт — отказ по суммарному счётчику документа
  assert.throws(() => extractPdfText(buf, { maxCmapEntries: 3 }), /CMap превышает лимит/);
  // лимит 4 — обе карты разбираются, текст извлечён (два показа — два куска)
  const pdf = extractPdfText(buf, { maxCmapEntries: 4 });
  assert.deepEqual(pdf.pages[0]!.pieces, ["A", "B"]);
});

// ---------------------------------------------------------------- №4: декодирование

test("481 №4: ширина кода из кодового пространства CMap (keys короче codespace)", () => {
  // ключи bfchar — 2 hex-цифры (однобайтовая эвристика), кодовое пространство
  // declares 2 байта: показ <0001> обязан декодироваться целиком, не по байтам
  const cmap = "begincodespacerange\n<0000> <FFFF>\nendcodespacerange\nbeginbfchar\n<01> <0410>\n<02> <0411>\nendbfchar";
  const buf = customFontPdf(
    "<</Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Sub /Encoding /Identity-H /ToUnicode 6 0 R>>",
    cmap,
    "<00010002> Tj",
  );
  const pdf = extractPdfText(buf);
  assert.deepEqual(pdf.pages[0]!.pieces, ["АБ"]);
  assert.equal(pdf.pages[0]!.decode_errors, 0);
});

test("481 №4: код вне CMap — неопределённость, даже если это печатный ASCII", () => {
  // карта знает только код 0x01; показ <0041> (ASCII «A») вне карты —
  // достоверность заявлять нельзя (полноту карты доказать нельзя)
  const cmap = "beginbfchar\n<01> <0410>\nendbfchar";
  const buf = customFontPdf(
    "<</Type /Font /Subtype /TrueType /BaseFont /AAAAAA+Sub /ToUnicode 6 0 R>>",
    cmap,
    "<0041> Tj <0001> Tj",
  );
  const pdf = extractPdfText(buf);
  // коды 0x00 и 0x41 вне однобайтовой карты — два неопределённых куска-замены;
  // полноту карты доказать нельзя, печатный ASCII-код не объявляется достоверным
  assert.ok(pdf.pages[0]!.decode_errors >= 2, "нет отметки неопределённости для кода вне карты");
  assert.deepEqual(pdf.pages[0]!.pieces, ["\uFFFD\uFFFD", "\uFFFDА"]);
});

// ---------------------------------------------------------------- №8: air_curtain

test("481 №8: air_curtain — прибор климата (эталон UI), а не мебель по подстроке curtain", () => {
  const ref = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "ui-ref-climate-air_curtain.json"), "utf8")) as {
    model_object: { name: string; plan: Record<string, number> };
  };
  // эталон UI: тепловая завеса рисуется ТОЛЬКО на листе «Кондиционеры»
  assert.equal(ref.model_object.name, "air_curtain");
  assert.deepEqual(Object.keys(ref.model_object.plan).sort(), ["conditioners"]);

  const cm = syntheticModel([{ site_id: "ac1", name: "air_curtain" }]);
  const buf = buildAlbum([{ shows: ["Лист 1", "Кондиционеры"] }]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  assert.equal(sheet(rep, "conditioners").applicable, "yes");
  assert.equal(sheet(rep, "conditioners").status, "pass");
  // единственная тепловая завеса — не предмет мебели: not_applicable, а не pass
  assert.equal(sheet(rep, "furniture").applicable, "no");
  assert.equal(sheet(rep, "furniture").status, "not_applicable");
});
