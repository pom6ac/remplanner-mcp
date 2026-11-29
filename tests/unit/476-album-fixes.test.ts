// Этап 476: исправления ревью 474 P2 (8 major) — album_check.
// Офлайн: синтетические PDF и модели, без сети и аккаунта. Каждый тест
// ссылается на пункт ревью .orca-reports/474-review-p2.md.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir as osTmpdir } from "node:os";
import { extractPdfText } from "../../src/album/pdf.ts";
import { checkAlbum } from "../../src/album/check.ts";
import { readAlbumFile } from "../../src/album/file.ts";
import { albumTools } from "../../src/server/tools-album.ts";
import { resolveRootedPath } from "../../src/paths-root.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { freshHome } from "./helpers/fresh-home.ts";
import { withOpenatSim, applyOpenatSim } from "./helpers/openat-sim.ts";
import type { CompactModel } from "../../src/model/compact.ts";
import type { AlbumCheckReport } from "../../src/album/types.ts";

// ---------------------------------------------------------------- PDF-билдер

/** Показ текста: строка — литеральный Tj; {hex} — hex Tj; {arr} — TJ-массив. */
type Show = string | { hex: string } | { rawAscii: string } | { arr: Array<string | { hex: string }> };

type PageSpec = {
  shows?: Show[];
};

/**
 * Синтетический PDF (jsPDF-подобный): шрифт-подмножество с ToUnicode CMap.
 * cmapBase — первый код глифа (0x100 по умолчанию; 1 — подмножество с кодами
 * 0001… как в пробе ревью 474 №4); fontName — BaseFont (Identity-H —
 * двухбайтовые коды); withCmap=false — шрифт без ToUnicode.
 */
function buildAlbum(pages: PageSpec[], opts: { cmapBase?: number; fontName?: string; withCmap?: boolean } = {}): Buffer {
  const cmapBase = opts.cmapBase ?? 0x100;
  const fontName = opts.fontName ?? "ABCDEF+TestFont";
  const withCmap = opts.withCmap ?? true;
  const chars = new Set<string>();
  const showText = (s: Show): string[] => (typeof s === "string" ? [s] : "hex" in s ? [s.hex] : "arr" in s ? s.arr.flatMap(showText) : []);
  for (const p of pages) for (const s of p.shows ?? []) for (const t of showText(s)) for (const ch of t) chars.add(ch);
  const list = [...chars].sort();
  const encode = (t: string): number[] => {
    const out: number[] = [];
    for (const ch of t) {
      const code = cmapBase + list.indexOf(ch);
      out.push(code >> 8, code & 0xff);
    }
    return out;
  };
  const toHex = (t: string): string => encode(t).map((b) => b.toString(16).padStart(2, "0")).join("");
  const esc = (t: string): string => encode(t).map((b) => (b === 0x28 || b === 0x29 || b === 0x5c) ? `\\${String.fromCharCode(b)}` : String.fromCharCode(b)).join("");
  const showBytes = (s: Show): number[] => {
    if (typeof s === "string") return [...`(${esc(s)})Tj `].map((c) => c.charCodeAt(0));
    if ("hex" in s) return [...`<${toHex(s.hex)}>Tj `].map((c) => c.charCodeAt(0));
    if ("rawAscii" in s) return [...`(${s.rawAscii})Tj `].map((c) => c.charCodeAt(0));
    const parts = s.arr
      .map((el) => (typeof el === "string" ? `(${esc(el)})` : `<${toHex(el.hex)}>`))
      .join(" ");
    return [...`[${parts}]TJ `].map((c) => c.charCodeAt(0));
  };
  const utf16hex = (s: string): string =>
    [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");

  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  const fontNum = 5 + 2 * pages.length;
  const cmapNum = fontNum + 1;
  const bfchar = list
    .map((c, i) => `<${(cmapBase + i).toString(16).padStart(4, "0")}> <${utf16hex(c)}>`)
    .join("\n");
  const cmapText = `beginbfchar\n${bfchar}\nendbfchar`;
  const objects: Buffer[] = [];
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, `<</Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length}>>`));
  for (const [i, page] of pages.entries()) {
    const bytes: number[] = [];
    for (const s of page.shows ?? []) bytes.push(...[..."BT /F1 12 Tf 1 0 0 1 50 800 Tm "].map((c) => c.charCodeAt(0)), ...showBytes(s), ...[..."ET\n"].map((c) => c.charCodeAt(0)));
    objects.push(body(3 + 2 * i, `<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${4 + 2 * i} 0 R>>`));
    objects.push(Buffer.concat([
      Buffer.from(`${4 + 2 * i} 0 obj\n<</Length ${bytes.length}>>\nstream\n`, "latin1"),
      Buffer.from(bytes),
      Buffer.from("endstream\nendobj\n", "latin1"),
    ]));
  }
  objects.push(body(fontNum, withCmap
    ? `<</Type /Font /Subtype /TrueType /BaseFont /${fontName} /ToUnicode ${cmapNum} 0 R>>`
    : `<</Type /Font /Subtype /TrueType /BaseFont /${fontName}>>`));
  if (withCmap) {
    objects.push(body(cmapNum, `<</Length ${cmapText.length}>>\nstream\n${cmapText}\nendstream`));
  }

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

/** PDF с одним объектом-страницей и заданным сырым потоком содержимого. */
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

// ---------------------------------------------------------------- модель

function syntheticModel(): CompactModel {
  const item = (site_id: string, name: string): CompactModel["items"][number] => ({
    id: site_id, site_id, name, x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0,
  });
  return {
    walls: [{ id: "W1", site_id: "w1", from: [0, 0], to: [4000, 0], len_mm: 4000, len_inner_mm: 4000, thickness_mm: 200, plan: "a", material: "a_block", openings: [] }],
    rooms: [
      { id: "R1", name: "Кухня", color: null, number: 1, area_m2: 12, area_axis_m2: 12, perimeter_mm: 14000, prs: { hidden: false, first_edge: null, disabled_edges: [] } },
      { id: "R2", name: "Санузел", color: null, number: 2, area_m2: 4, area_axis_m2: 4, perimeter_mm: 8000, prs: { hidden: false, first_edge: null, disabled_edges: [] } },
    ],
    items: [
      item("tbl1", "dining_table"),
      item("sok1", "socket_group"),
    ],
    pillars: [], rigels: [], gas_lines: [],
    pipes: [{ id: "TP1", site_id: "p1", type: "drainage_pipe", from: [0, 0], to: [1000, 0], vertexes: 2, length_mm: 1000, connected: ["tbl1"] }],
    terrace_borders: [], territory_borders: [], level_holes: [], zone_delimiters: [], ceiling_rigels: [],
    led_strips: [], stripes_light: [], line_strips: [], cables: [], cables_socket: [], cables_warm_floor: [],
    cables_conditioner: [], shields: [], warm_floors: [], pipes_warm_floor: [], pipes_conditioner: [],
    pipes_heat: [], pipes_ventilation: [], custom_plans: [], freelines: [], thick_lines: [], free_figures: [],
    pictures: [], wall_moldings: [], wall_niches: [], total_height_mm: 2700,
  } as unknown as CompactModel;
}

function check(buf: Buffer, cm: CompactModel = syntheticModel(), limits = {}): AlbumCheckReport {
  return checkAlbum(extractPdfText(buf, limits), cm, {
    path: "test.pdf", sha256: "ab".repeat(32), size_bytes: buf.length,
    modified_at: "2026-11-30T10:00:00.000Z",
  });
}

function sheet(rep: AlbumCheckReport, key: string): AlbumCheckReport["sheets"][number] {
  const r = rep.sheets.find((x) => x.key === key);
  assert.ok(r, `нет строки листа ${key}`);
  return r;
}

function attr(rep: AlbumCheckReport, pred: (a: AlbumCheckReport["attributes"][number]) => boolean): AlbumCheckReport["attributes"][number] {
  const a = rep.attributes.find(pred);
  assert.ok(a, "нет строки атрибута");
  return a;
}

// ---------------------------------------------------------------- №1: бюджеты

test("476 №1: zip-бомба FlateDecode — отказ по лимиту распакованного потока, не чтение сырых байт", () => {
  const bomb = deflateSync(Buffer.alloc(4 * 1024 * 1024));
  const buf = rawStreamPdf(bomb, "<</Length " + bomb.length + " /Filter /FlateDecode>>");
  assert.throws(() => extractPdfText(buf, { maxStreamBytes: 1024 }), /распакованный поток превышает лимит/);
  // без лимита — распаковка идёт, страница без текстовых операторов пустая
  const pdf = extractPdfText(buf);
  assert.equal(pdf.pages[0]!.pieces.length, 0);
});

test("476 №1: суммарный бюджет потоков — два сжатых потока по 600 байт при лимите 1000", () => {
  // собираем вручную: две страницы, содержимое каждой — FlateDecode-поток
  const chunk = deflateSync(Buffer.from("x".repeat(600)));
  const dict = `<</Length ${chunk.length} /Filter /FlateDecode>>`;
  const objects: string[] = [
    "1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n",
    "2 0 obj\n<</Type /Pages /Kids [3 0 R 5 0 R] /Count 2>>\nendobj\n",
    "3 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 800 600] /Contents 4 0 R>>\nendobj\n",
    "5 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 800 600] /Contents 6 0 R>>\nendobj\n",
  ];
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const parts: Buffer[] = [head];
  const offsets: number[] = [];
  let size = head.length;
  const push = (b: Buffer): void => {
    offsets.push(size);
    size += b.length;
    parts.push(b);
  };
  for (const o of objects) push(Buffer.from(o, "latin1"));
  for (const num of [4, 6]) {
    push(Buffer.concat([
      Buffer.from(`${num} 0 obj\n${dict}\nstream\n`, "latin1"),
      chunk,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]));
  }
  const tail = Buffer.from(
    `xref\n0 7\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 7 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  const buf = Buffer.concat([...parts, tail]);
  // этап 483: второй поток упирается в ОСТАТОК суммарного бюджета до выделения
  // (лимит потока не исчерпан) — отказ по лимиту распаковки, а не чтение сырых байт
  assert.throws(() => extractPdfText(buf, { maxTotalStreamBytes: 1000 }), /распакованный поток превышает лимит/);
});

test("476 №1: лимит объёма декодированного текста и лимит записей CMap", () => {
  const buf = buildAlbum([{ shows: ["Мебель", "Сантехника", "Водоснабжение"] }]);
  assert.throws(() => extractPdfText(buf, { maxTextChars: 5 }), /объём декодированного текста/);
  assert.throws(() => extractPdfText(buf, { maxCmapEntries: 3 }), /CMap превышает лимит/);
});

test("476 №1: прерываемый дедлайн разбора", () => {
  const buf = buildAlbum([{ shows: ["Мебель"] }]);
  assert.throws(() => extractPdfText(buf, { deadlineMs: 0 }), /дедлайн/);
});

// ------------------------------------------------- №1/№4: недекодируемый поток

test("476 №1: поток с битым FlateDecode — неизвестный результат, а не сырые байты как текст", () => {
  const garbage = Buffer.from("это точно не deflate-поток, просто байты", "latin1");
  const buf = rawStreamPdf(garbage, `<</Length ${garbage.length} /Filter /FlateDecode>>`);
  const pdf = extractPdfText(buf);
  assert.equal(pdf.pages.length, 1);
  assert.equal(pdf.pages[0]!.pieces.length, 0);
  assert.ok(pdf.pages[0]!.decode_errors > 0, "нет отметки ошибки декодирования");
  // проверка альбома: состав неизвестен — unknown, а не «листов нет»
  const rep = check(buf);
  assert.equal(sheet(rep, "a").status, "unknown");
});

// ---------------------------------------------------------------- №4: декодирование

test("476 №4: двухбайтовый codespace с кодами 0001… — кириллица без «�», hex и литералы TJ в порядке", () => {
  const buf = buildAlbum(
    [{ shows: ["А", { hex: "Б" }, { arr: ["В", { hex: "Г" }] }] }],
    { cmapBase: 1, fontName: "AAAAAA+Identity-H" },
  );
  const pdf = extractPdfText(buf);
  assert.deepEqual(pdf.pages[0]!.pieces, ["А", "Б", "ВГ"]);
  assert.equal(pdf.pages[0]!.decode_errors, 0);
});

test("476 №4: шрифт без ToUnicode — ASCII читается, 2-байтовые коды — явная неопределённость", () => {
  // ASCII-показ без переключения шрифта — читается как есть
  const ascii = buildAlbum([{ shows: [{ rawAscii: "310" }] }], { withCmap: false, fontName: "Arial" });
  const pdf = extractPdfText(ascii);
  assert.deepEqual(pdf.pages[0]!.pieces, ["310"]);
  assert.equal(pdf.pages[0]!.decode_errors, 0);
  // кириллица двухбайтовыми кодами без ToUnicode декодирована быть не может
  const cyr = buildAlbum([{ shows: ["Мебель"] }], { withCmap: false, fontName: "Arial" });
  const pdf2 = extractPdfText(cyr);
  assert.deepEqual(pdf2.pages[0]!.pieces, []);
  assert.ok(pdf2.pages[0]!.decode_errors > 0, "нет отметки неопределённости");
});

// ---------------------------------------------------------------- битый xref

test("476: битый xref не мешает разбору (парсер идёт по объектам) и не даёт INTERNAL", () => {
  const buf = buildAlbum([{ shows: ["Лист 1", "Мебель"] }]);
  const broken = Buffer.from(
    buf.toString("latin1").replace(/trailer[\s\S]*$/, "trailer\n<</Size 99 /Root 1 0 R>>\nstartxref\n999999999\n%%EOF\n"),
    "latin1",
  );
  const pdf = extractPdfText(broken);
  assert.deepEqual(pdf.pages[0]!.pieces, ["Лист 1", "Мебель"]);
});

// ---------------------------------------------------------------- №5: сопоставление

test("476 №5: точный заголовок приоритетен; встроенный лист не получает pass по чужой странице", () => {
  const cm = syntheticModel();
  (cm.custom_plans as unknown[]).push({ id: "S1", site_id: "custom1", name: "Мебель кухни", after_plan: "a", content: [] });
  const rep = check(buildAlbum([
    { shows: ["Проект №4711", "Лист 1", "Исходный план", "310", "H=270"] },
    { shows: ["Лист 2", "Мебель кухни"] },
  ]), cm);
  assert.equal(sheet(rep, "custom:custom1").status, "pass");
  // «Мебель» нужен (dining_table) — префикс «Мебель …» на чужой странице —
  // только УПОМИНАНИЕ (ревью 479 №5): не заголовок листа, unknown вместо
  // прежнего pass по префиксу и вместо conflict «нужен и нет»
  assert.equal(sheet(rep, "furniture").status, "unknown");
});

test("476 №5: упоминание листа в тексте другой страницы не дублирует лист", () => {
  const cm = syntheticModel();
  (cm.custom_plans as unknown[]).push({ id: "S1", site_id: "custom1", name: "Мебель кухни", after_plan: "a", content: [] });
  const rep = check(buildAlbum([
    { shows: ["Лист 1", "Исходный план"] },
    { shows: ["Лист 2", "Мебель кухни"] },
    { shows: ["Лист 3", "Мебель кухни в наличии — см. ведомость"] },
  ]), cm);
  const custom = sheet(rep, "custom:custom1");
  assert.equal(custom.status, "pass");
  assert.deepEqual(custom.pages, [2]);
});

// ---------------------------------------------------------------- №6: смешанный альбом

test("476 №6: страница без текста — отсутствие листа unknown, а не conflict", () => {
  // полностью читаемый альбом без «Розеток» — конфликт «нужен и нет»
  const full = buildAlbum([{ shows: ["Лист 1", "Водоснабжение", "310", "H=270"] }]);
  assert.equal(sheet(check(full), "sockets").status, "conflict");
  // вторая страница лишилась текста (чистим только ВТОРОЙ поток содержимого):
  // состав известен не полностью
  let n = 0;
  const stripped = Buffer.from(
    buildAlbum([
      { shows: ["Лист 1", "Водоснабжение", "310", "H=270"] },
      { shows: ["Лист 2", "Розетки"] },
    ]).toString("latin1").replace(/\([^)]*?\)Tj /g, (m) => (++n >= 5 ? "" : m)),
    "latin1",
  );
  const rep = check(stripped);
  assert.equal(sheet(rep, "water").status, "pass");
  assert.equal(sheet(rep, "sockets").status, "unknown");
  // атрибуты по нечитаемой странице — unknown
  assert.equal(attr(rep, (a) => a.page === 2 && a.check === "Штамп/номер листа").status, "unknown");
});

// ---------------------------------------------------------------- №7: контекст признаков

test("476 №7: одиночное число (год «2026») и пара голых чисел — не pass по размерам", () => {
  const rep = check(buildAlbum([{ shows: ["Лист 1", "Исходный план", "2026"] }]));
  assert.equal(attr(rep, (a) => a.page === 1 && a.check === "Размерные подписи на плане").status, "unknown");
  // ревью 482 №7: два голых трёхзначных числа (номера изделий, строки оглавления)
  // — свидетельства размерной линии не дают, unknown
  const rep2 = check(buildAlbum([{ shows: ["Лист 1", "Исходный план", "310", "270"] }]));
  assert.equal(attr(rep2, (a) => a.page === 1 && a.check === "Размерные подписи на плане").status, "unknown");
  // явная размерная отметка — pass
  const rep3 = check(buildAlbum([{ shows: ["Лист 1", "Исходный план", "H=270"] }]));
  assert.equal(attr(rep3, (a) => a.page === 1 && a.check === "Размерные подписи на плане").status, "pass");
});

test("476 №7: «Условные обозначения отсутствуют» — не pass по легенде", () => {
  const cm = syntheticModel();
  cm.items.push({
    id: "wc1", site_id: "wc1", name: "toilet", x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 400, depth_mm: 400, height_mm: 0,
  } as CompactModel["items"][number]);
  const rep = check(buildAlbum([
    { shows: ["Лист 1", "Сантехника", "Условные обозначения отсутствуют"] },
  ]), cm);
  const legend = attr(rep, (a) => a.sheet === "Сантехника" && a.check.startsWith("Легенда"));
  assert.equal(legend.status, "unknown");
  assert.match(legend.fact ?? "", /отсутств/);
});

// ---------------------------------------------------------------- №8: вентиляция и мебель

test("476 №8: прибор вентиляции без трасс — лист «Вентиляция» нужен, «Кондиционеры» — не нужен", () => {
  const cm = syntheticModel();
  cm.items = [{
    id: "v1", site_id: "v1", name: "ventilation_hole", x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 100, depth_mm: 100, height_mm: 0,
  } as CompactModel["items"][number]];
  cm.walls = [];
  cm.pipes = [];
  const buf = buildAlbum([{ shows: ["Лист 1", "Вентиляция"] }]);
  const rep = check(buf, cm);
  assert.equal(sheet(rep, "ventilation").applicable, "yes");
  assert.equal(sheet(rep, "ventilation").status, "pass");
  assert.equal(sheet(rep, "conditioners").status, "not_applicable");
  // известный прибор — не мебель: not_applicable, а не pass по умолчанию
  assert.equal(sheet(rep, "furniture").status, "not_applicable");
});

test("476 №8: предмет с неизвестным именем — не мебель по умолчанию, применимость unknown", () => {
  const cm = syntheticModel();
  cm.items = [{
    id: "u1", site_id: "u1", name: "med_delivery_robot", x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 400, depth_mm: 400, height_mm: 0,
  } as CompactModel["items"][number]];
  cm.walls = [];
  cm.pipes = [];
  const rep = check(buildAlbum([{ shows: ["Проект №1"] }]), cm);
  const furn = sheet(rep, "furniture");
  assert.equal(furn.applicable, "unknown");
  assert.equal(furn.status, "unknown");
});

// ---------------------------------------------------------------- №2: без создания exports

const fixtureModel = (): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json"), "utf8"));

test("476 №2: album_check не создаёт exports и не меняет права существующего", async () => {
  const handler = albumTools()["album_check"]!.handler;
  // этап 481: свой временный HOME — изначально отсутствующий exports, никакой
  // рекурсивной очистки общего корня
  const home = freshHome();
  // этап 483: rooted-чтение — через имитацию /proc/self/fd (ревью 482 №3)
  const restoreSim = applyOpenatSim();
  try {
    // каталога exports нет — чтение отсутствующего файла даёт ошибку и НЕ создаёт каталог
    const miss = await handler({ path: "нет-файла.pdf", model: fixtureModel() });
    assert.ok(miss.isError);
    assert.ok(!existsSync(EXPORTS_DIR), "exports создан read-only инструментом");
    // существующий каталог — режим не меняется (0705 условно «широкий» для проверки)
    mkdirSync(EXPORTS_DIR, { recursive: true });
    chmodSync(EXPORTS_DIR, 0o705);
    writeFileSync(join(EXPORTS_DIR, "ok476.pdf"), buildAlbum([{ shows: ["Лист 1", "Исходный план", "310", "H=270"] }]));
    const res = await handler({ path: "ok476.pdf", model: fixtureModel() });
    if (res.isError) console.error("476 №2 handler error:", (res.content![0] as { text: string }).text);
    assert.ok(!res.isError);
    assert.equal(statSync(EXPORTS_DIR).mode & 0o777, 0o705, "chmod существующего каталога");
  } finally {
    restoreSim();
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- №3: TOCTOU

test("476 №3: подмена родительского каталога на symlink между resolve и чтением — отказ", () => {
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    const sub = join(EXPORTS_DIR, "sub476");
    const subReal = join(EXPORTS_DIR, "sub476-real");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "album.pdf"), buildAlbum([{ shows: ["Лист 1", "Мебель"] }]));
    const outside = mkdtempSync(join(osTmpdir(), "album-outside-"));
    writeFileSync(join(outside, "album.pdf"), Buffer.from("чужой файл вне exports", "latin1"));

    const resolved = resolveRootedPath("sub476/album.pdf", EXPORTS_DIR, { ext: ".pdf", label: "exports", create: false });
    // путь читается от realRoot (как в обработчике): absolute сохраняет префикс
    // пользователя (/var → /private/var), а граница проверяется от realRoot
    const target = join(resolved.realRoot, resolved.relative);
    // подмена: sub → ссылка наружу (гонка: между resolveRootedPath и readAlbumFile)
    renameSync(sub, subReal);
    symlinkSync(outside, sub);
    try {
      // этап 483: rooted-чтение — через имитацию /proc/self/fd (ревью 482 №3)
      assert.throws(
        () => withOpenatSim(() => readAlbumFile(target, resolved.relative, { rootDir: resolved.realRoot })),
        /символическ/,
      );
    } finally {
      rmSync(sub);
      renameSync(subReal, sub);
    }
    // штатное чтение после восстановления работает (закреплённый обход от fd)
    const ok = withOpenatSim(() => readAlbumFile(target, resolved.relative, { rootDir: resolved.realRoot }));
    assert.equal(ok.revision.sha256.length, 64);
    rmSync(outside, { recursive: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("476 №3: symlink-файл и жёсткая ссылка отклоняются", () => {
  const home = freshHome();
  const target = mkdtempSync(join(osTmpdir(), "album-outside-"));
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(target, "album.pdf"), buildAlbum([{ shows: ["Лист 1"] }]));
    symlinkSync(join(target, "album.pdf"), join(EXPORTS_DIR, "link476.pdf"));
    assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "link476.pdf")), /символической ссылкой/);
    // жёсткая ссылка на файл вне корня — nlink > 1, отказ
    const outside = join(target, "hard.pdf");
    writeFileSync(outside, buildAlbum([{ shows: ["Лист 1"] }]));
    linkSync(outside, join(EXPORTS_DIR, "hard476.pdf"));
    assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "hard476.pdf")), /жёстких ссылок/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("476 №3: отсутствующий файл — «файл не найден», без создания чего-либо", () => {
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    assert.throws(() => readAlbumFile(join(EXPORTS_DIR, "нет-файла.pdf")), /файл не найден/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
