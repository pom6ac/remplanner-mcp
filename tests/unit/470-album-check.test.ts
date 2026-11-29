// Этап 470 (P2): album_check — проверка комплектности готового PDF-альбома.
// Офлайн: синтетический PDF строится программно (без ПДн; тексты — служебные
// названия листов и штампов). Пункты приёмки: полный альбом, неполный,
// нечитаемый файл; штамп/легенда/размеры; пользовательский лист; ревизия файла.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractPdfText } from "../../src/album/pdf.ts";
import { checkAlbum } from "../../src/album/check.ts";
import { readAlbumFile } from "../../src/album/file.ts";
import { albumTools } from "../../src/server/tools-album.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { freshHome } from "./helpers/fresh-home.ts";
import { applyOpenatSim } from "./helpers/openat-sim.ts";
import type { CompactModel } from "../../src/model/compact.ts";
import type { AlbumCheckReport } from "../../src/album/types.ts";

// ---------------------------------------------------------------- PDF-билдер

/**
 * Синтетический PDF со шрифтом-подмножеством и ToUnicode CMap (как у альбомов
 * remplanner: jsPDF, ариал-подобный штамп). twoByte — коды глифов двухбайтовые.
 */
function buildAlbum(pages: Array<{ texts: string[] }>): Buffer {
  const chars = new Set<string>();
  for (const p of pages) for (const t of p.texts) for (const ch of t) chars.add(ch);
  const list = [...chars].sort();
  const base = 0x100; // двухбайтовые коды глифов — без коллизий с байтами '(' ')' '\\'
  const encode = (t: string): number[] => {
    const out: number[] = [];
    for (const ch of t) {
      const code = base + list.indexOf(ch);
      out.push(code >> 8, code & 0xff);
    }
    return out;
  };
  const utf16hex = (s: string): string =>
    [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");

  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  const fontNum = 5 + 2 * pages.length;
  const cmapNum = fontNum + 1;
  const bfchar = list
    .map((c, i) => `<${(base + i).toString(16).padStart(4, "0")}> <${utf16hex(c)}>`)
    .join("\n");
  const cmapText = `beginbfchar\n${bfchar}\nendbfchar`;
  const objects: Buffer[] = [];
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, `<</Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length}>>`));
  for (const [i, page] of pages.entries()) {
    const bytes: number[] = [];
    for (const t of page.texts) {
      bytes.push(...[..."BT /F1 12 Tf 1 0 0 1 50 800 Tm ("].map((c) => c.charCodeAt(0)));
      for (const b of encode(t)) {
        // как в реальных альбомах jsPDF: '(' ')' '\' внутри литеральной строки экранируются
        if (b === 0x28 || b === 0x29 || b === 0x5c) bytes.push(0x5c);
        bytes.push(b);
      }
      bytes.push(...[...")Tj ET\n"].map((c) => c.charCodeAt(0)));
    }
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

// ---------------------------------------------------------------- модель

/** Компактная модель для проверок: стены, комнаты, мебель, сантехника, вода, свет. */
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
      item("snk1", "sink_standalone"),
      item("wc1", "toilet"),
      item("wsp1", "waterspot_sink"),
      item("lmp1", "ceiling_lamp"),
      item("sok1", "socket_group"),
    ],
    pillars: [], rigels: [], gas_lines: [],
    pipes: [{ id: "TP1", site_id: "p1", type: "drainage_pipe", from: [0, 0], to: [1000, 0], vertexes: 2, length_mm: 1000, connected: ["snk1"] }],
    terrace_borders: [], territory_borders: [], level_holes: [], zone_delimiters: [], ceiling_rigels: [],
    led_strips: [], stripes_light: [], line_strips: [], cables: [], cables_socket: [], cables_warm_floor: [],
    cables_conditioner: [], shields: [], warm_floors: [], pipes_warm_floor: [], pipes_conditioner: [],
    pipes_heat: [], pipes_ventilation: [], custom_plans: [], freelines: [], thick_lines: [], free_figures: [],
    pictures: [], wall_moldings: [], wall_niches: [], total_height_mm: 2700,
  } as unknown as CompactModel;
}

/** Полный синтетический альбом: листы по применимости модели + обложка отсутствует. */
function fullAlbumPages(): Array<{ texts: string[] }> {
  return [
    { texts: ["Проект №4711", "Лист 1", "Исходный план", "310", "H=270"] },
    { texts: ["Проект №4711", "Лист 2", "Мебель"] },
    { texts: ["Проект №4711", "Лист 3", "Сантехника", "Условные обозначения:"] },
    { texts: ["Проект №4711", "Лист 4", "Водоснабжение"] },
  ];
}

function check(buf: Buffer, cm: CompactModel = syntheticModel()): AlbumCheckReport {
  return checkAlbum(extractPdfText(buf), cm, {
    path: "test.pdf", sha256: "ab".repeat(32), size_bytes: buf.length,
    modified_at: "2026-11-30T10:00:00.000Z",
  });
}

function sheet(rep: AlbumCheckReport, key: string): AlbumCheckReport["sheets"][number] {
  const r = rep.sheets.find((x) => x.key === key);
  assert.ok(r, `нет строки листа ${key}`);
  return r;
}

// ---------------------------------------------------------------- тесты

test("470: парсер — кириллица по 2-байтовому ToUnicode, порядок страниц", () => {
  const pdf = extractPdfText(buildAlbum([
    { texts: ["Лист 1", "Исходный план", "310"] },
    { texts: ["Лист 2", "Мебель"] },
  ]));
  assert.equal(pdf.version, "1.4");
  assert.equal(pdf.pages.length, 2);
  assert.deepEqual(pdf.pages[0]!.pieces, ["Лист 1", "Исходный план", "310"]);
  assert.deepEqual(pdf.pages[1]!.pieces, ["Лист 2", "Мебель"]);
});

test("470: нечитаемый файл — понятная ошибка, а не отчёт", () => {
  assert.throws(() => extractPdfText(Buffer.from("это не PDF, просто текст")), /не является PDF/);
  // усечённый: заголовок есть, страницы отсутствуют
  assert.throws(() => extractPdfText(Buffer.from("%PDF-1.4\nобрыв")), /страницы не найдены/);
});

test("470 (полный): нужен и есть → pass, нужен и нет → conflict, не нужен → not_applicable", () => {
  const rep = check(buildAlbum(fullAlbumPages()));
  assert.equal(sheet(rep, "a").status, "pass");
  assert.deepEqual(sheet(rep, "a").pages, [1]);
  assert.equal(sheet(rep, "furniture").status, "pass");
  assert.equal(sheet(rep, "santeh").status, "pass");
  assert.equal(sheet(rep, "water").status, "pass");
  assert.equal(sheet(rep, "sockets").status, "conflict");
  assert.equal(sheet(rep, "light").status, "conflict");
  assert.equal(sheet(rep, "projections").status, "conflict");
  assert.equal(sheet(rep, "b").status, "not_applicable");
  assert.equal(sheet(rep, "warm_floor").status, "not_applicable");
  assert.equal(sheet(rep, "floor_cap").status, "not_applicable");
  // применимость по компактной модели не видна — unknown, не догадка
  assert.equal(sheet(rep, "walls").status, "unknown");
  assert.equal(sheet(rep, "walls").applicable, "unknown");
});

test("470 (неполный): удалённая страница — conflict у листа, остальные не задеты", () => {
  const pages = fullAlbumPages().filter((_, i) => i !== 2); // без «Сантехники»
  const rep = check(buildAlbum(pages));
  assert.equal(sheet(rep, "santeh").status, "conflict");
  assert.equal(sheet(rep, "furniture").status, "pass");
  const stamp = rep.attributes.find((a) => a.page === 3);
  assert.ok(stamp);
  assert.equal(stamp.sheet, "Водоснабжение");
});

test("470: атрибуты — штамп/номер, легенда, размеры на плане обмера", () => {
  const rep = check(buildAlbum(fullAlbumPages()));
  const stamp1 = rep.attributes.find((a) => a.page === 1 && a.check === "Штамп/номер листа");
  assert.equal(stamp1!.status, "pass");
  assert.equal(stamp1!.fact, "Лист 1");
  const dims = rep.attributes.find((a) => a.page === 1 && a.check === "Размерные подписи на плане");
  assert.equal(dims!.status, "pass");
  const legendSanteh = rep.attributes.find((a) => a.sheet === "Сантехника" && a.check.startsWith("Легенда"));
  assert.equal(legendSanteh!.status, "pass");
  // легенда не найдена в тексте — unknown (сущности вида листа есть), без ложного pass
  const legendFurniture = rep.attributes.find((a) => a.sheet === "Мебель" && a.check.startsWith("Легенда"));
  assert.equal(legendFurniture!.status, "unknown");
  assert.match(legendFurniture!.needs.join(" "), /визуально/);
});

test("470: обложка альбома — не лист, штамп not_applicable", () => {
  const rep = check(buildAlbum([{ texts: ["Альбом 4711", "remplanner-mcp, 2026"] }, ...fullAlbumPages()]));
  const cover = rep.pages.find((p) => p.page === 1);
  assert.equal(cover!.kind, "cover");
  const attr = rep.attributes.find((a) => a.page === 1);
  assert.equal(attr!.status, "not_applicable");
  assert.deepEqual(sheet(rep, "a").pages, [2]);
});

test("470: страница с размерами без заголовка — кандидат в «Исходный план», unknown", () => {
  const pages = [{ texts: ["310", "H=270", "S=20.80 м"] }, ...fullAlbumPages().slice(1)];
  const rep = check(buildAlbum(pages));
  const a = sheet(rep, "a");
  assert.equal(a.status, "unknown");
  assert.equal(a.present, null);
  assert.deepEqual(a.pages, [1]);
});

test("470: пользовательский лист модели ожидается в альбоме по названию", () => {
  const cm = syntheticModel();
  (cm.custom_plans as unknown[]).push({ id: "S1", site_id: "custom1", name: "Узлы и примыкания", after_plan: "a", content: [] });
  const missing = check(buildAlbum(fullAlbumPages()), cm);
  assert.equal(missing.sheets.find((r) => r.key === "custom:custom1")!.status, "conflict");
  const present = check(buildAlbum([...fullAlbumPages(), { texts: ["Лист 5", "Узлы и примыкания"] }]), cm);
  assert.equal(present.sheets.find((r) => r.key === "custom:custom1")!.status, "pass");
});

test("470: разделы «чего в альбоме нет» — unknown и «дополнить вручную», без генерации", () => {
  const rep = check(buildAlbum(fullAlbumPages()));
  const expected = ["Узлы", "Спецификации", "открытых вопросов", "Ревизия комплекта", "контрольного обмера"];
  for (const part of expected) {
    const row = rep.manual.find((m) => m.check.includes(part));
    assert.ok(row, `нет ручного пункта «${part}»`);
    assert.equal(row.status, "unknown");
    assert.match(row.needs.join(" "), /вручную/);
  }
  assert.equal(rep.manual.length, 5);
});

test("470: ревизия файла — страницы, версия PDF; текст не извлекается → unknown", () => {
  const buf = buildAlbum(fullAlbumPages());
  const rep = check(buf);
  assert.equal(rep.file.pdf_version, "1.4");
  assert.equal(rep.file.pages, 4);
  assert.equal(rep.read_only, true);

  // страницы без текстовых операторов: состав определить нельзя — unknown
  const stripped = Buffer.from(
    buildAlbum([{ texts: ["Исходный план"] }]).toString("latin1").replace(/\([^)]*?\)Tj/g, ""),
    "latin1",
  );
  const empty = check(stripped);
  assert.ok(empty.sheets.every((r) => r.status === "unknown" || r.status === "not_applicable"), empty.sheets.filter((r) => r.status === "conflict").map((r) => r.key).join(","));
});

test("470 (MCP): album_check читает файл из exports, отвергает выход за корень", async () => {
  // этап 483: свой свежий HOME; rooted-чтение — через имитацию /proc/self/fd
  // (на платформе без openat-readAlbumFile отказывает fail-closed, ревью 482 №3)
  const home = freshHome();
  const restoreSim = applyOpenatSim();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true, mode: 0o700 });
    const buf = buildAlbum(fullAlbumPages());
    writeFileSync(join(EXPORTS_DIR, "album-check-test.pdf"), buf);
    const model = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json"), "utf8"));
    const handler = albumTools()["album_check"]!.handler;

    const okResult = await handler({ path: "album-check-test.pdf", model });
    assert.ok(!okResult.isError);
    const report = JSON.parse((okResult.content![0] as { text: string }).text) as AlbumCheckReport;
    assert.equal(report.file.pages, 4);
    assert.equal(report.file.size_bytes, buf.length);
    assert.equal(report.file.sha256.length, 64);
    assert.ok(!Number.isNaN(Date.parse(report.file.modified_at)));
    // проверяемый лист по фикстуре: водоснабжение нужно (труба канализации) и есть
    assert.equal(sheet(report, "water").status, "pass");
    assert.equal(sheet(report, "furniture").status, "pass");

    const outside = await handler({ path: "../secret.pdf", model });
    assert.ok(outside.isError);
    assert.match((outside.content![0] as { text: string }).text, /выходит за корень exports/);

    // нечитаемый файл внутри корня — понятная ошибка, не INTERNAL
    writeFileSync(join(EXPORTS_DIR, "album-check-broken.pdf"), Buffer.from("%PDF-1.4\nбитый"));
    const broken = await handler({ path: "album-check-broken.pdf", model });
    assert.ok(broken.isError);
    assert.match((broken.content![0] as { text: string }).text, /страницы не найдены/);
  } finally {
    restoreSim();
    rmSync(home, { recursive: true, force: true });
  }
});

test("470: readAlbumFile — sha256 стабилен между чтениями", () => {
  // этап 483: чтение — в собственном свежем HOME, очистке подлежит только он
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true, mode: 0o700 });
    const p = join(EXPORTS_DIR, "album-check-hash.pdf");
    writeFileSync(p, buildAlbum(fullAlbumPages()));
    const a = readAlbumFile(p);
    const b = readAlbumFile(p);
    assert.equal(a.revision.sha256, b.revision.sha256);
    assert.equal(a.revision.size_bytes, b.revision.size_bytes);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
