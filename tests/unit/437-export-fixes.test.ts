// Этап 437: исправления по ревью 436 (экспорт PDF/PNG).
// Юнит-тесты без сети и без браузера: evaluate-функции исполняются в vm-контексте
// с фейковым window (модель страницы эмулируется по бандлу 429/769).
// Покрываются находки: №1 (умолчание листов по старому фонду), №3 (граница до
// mkdir/chmod, отказ не меняет внешний каталог), №4 (изоляция настроек $Printer),
// №5 (флаг projections), №6 (старые имена навигации), №7 (мьютекс страницы и
// эпоха download), №10 (целостность PNG и фактический лист), №11 (гард пустого
// проекта только у PDF). minor 8 — механика pageEditDigest.
// Фейковая страница — tests/unit/helpers/fake-printer-page.ts (общая с 445).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  exportEditorPdf, exportEditorPng, extraSheetsForOldFund, pageEditDigestInPage,
  pngInfo, publishExport, resolveExportPath, type ExportPrepared,
} from "../../src/export.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { McpError } from "../../src/errors.ts";
import { fsCheckCalls } from "../../src/paths-root.ts";
import { freshHome } from "./helpers/fresh-home.ts";
import { fakeDownload, makeFakePage, pdfBuf, pngBuf, type FakeDownload } from "./helpers/fake-printer-page.ts";

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);

// ---------- №1: умолчание листов по профильным сущностям ----------

test("437 №1: extraSheetsForOldFund — старый фонд даёт radiators/water, демонтаж и посторонние предметы — нет", () => {
  // форма модели сайта: items[id] — сам props (name/plan/demount на верхнем уровне)
  const model = {
    items: {
      i1: { name: "radiator_old", plan: { a: 1 } }, // старый радиатор
      i2: { name: "water_column_cold", plan: { a: 1 } }, // ввод воды
      i3: { name: "water", plan: { a: 1 } },
      i4: { name: "radiator_old", plan: { a: 1 }, demount: 1 }, // демонтирован → нет
      i5: { name: "sofa", plan: { a: 1 } }, // посторонний с plan.a → отрицательный контроль
      i6: { name: "sofa", plan: { furniture: 1 } },
      i7: { props: { name: "ceiling_water", plan: { a: 1 } } }, // вложенная форма — тоже видна
    },
  };
  assert.deepEqual(extraSheetsForOldFund(model).sort(), ["radiators", "water"].sort());
  assert.deepEqual(extraSheetsForOldFund({ items: {} }), []);
  assert.deepEqual(extraSheetsForOldFund(undefined), []);
});

test("437 №1: умолчание PDF — номера передаются явно, старый фонд добавлен, on() один раз", async () => {
  const page = makeFakePage({
    editorPicks: ["a"], // бандл не помечает radiators/water (предметы с plan.a)
    walls: 5,
  });
  const model = { items: { i1: { name: "radiator_old", plan: { a: 1 } }, i2: { name: "water", plan: { a: 1 } } } };
  const p = await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model });
  const printer = page.__printer();
  assert.equal(printer["onCount"], 1, "on() вызван ровно один раз");
  const call = (printer["onLog"] as Record<string, unknown>[])[0]!;
  assert.equal(call["allPlans"], 0, "выбор передан явно (allPlans=0)");
  // номера a(1)+radiators(5)+water(8)
  assert.deepEqual([...(call["checkedPages"] as number[])].sort(), [1, 5, 8]);
  assert.deepEqual(p.sheets.sort(), ["a", "radiators", "water"].sort());
});

test("437 №1: отрицательный контроль — модель без старого фонда не добавляет листов", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2 });
  const model = { items: { i1: { name: "sofa", plan: { a: 1 } } } };
  const p = await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model });
  const call = (page.__printer()["onLog"] as Record<string, unknown>[])[0]!;
  assert.deepEqual([...(call["checkedPages"] as number[])].sort(), [1], "только лист a от эвристики");
  assert.deepEqual(p.sheets, ["a"]);
});

// ---------- №4: изоляция настроек $Printer ----------

test("437 №4: PDF→PDF и PNG→PDF — настройки не протекают; author без title даёт обложку", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2 });

  // 1) PDF с обложкой/автором/легендами=false
  await exportEditorPdf(page, { cover: { title: "Титул", author: "Автор" }, legends: false, timeoutMs: 5000 }, "1");
  let call = (page.__printer()["onLog"] as Record<string, unknown>[])[0]!;
  assert.equal(call["cover"], "pdf_cover_1.svg");
  assert.equal(call["coverTitle"], "Титул");
  assert.equal(call["author"], "Автор");
  assert.equal(call["hideLegends"], 1);

  // 2) PNG — меняет hideLegends/scaleBy*/fontScale (бандл), восстановление возвращает
  await exportEditorPng(page, { sheet: "a", timeoutMs: 5000 }, "1");
  let P = page.__printer();
  assert.equal(P["hideLegends"], 0, "png() поставил 1, восстановление вернуло 0");
  assert.equal(P["scaleByTerritories"], 0);
  assert.equal(P["fontScale"], "auto");

  // 3) PDF без параметров — умолчания конструктора, обложки нет
  await exportEditorPdf(page, { timeoutMs: 5000 }, "1");
  call = (page.__printer()["onLog"] as Record<string, unknown>[])[1]!;
  assert.equal(call["cover"], "", "cover предыдущего заказа не протекает");
  assert.equal(call["author"], "", "author не протекает");
  assert.equal(call["hideLegends"], 0, "легенды по умолчанию включены");
  assert.equal(call["orientation"], "p");
  assert.equal(call["coverTitle"], "");

  // 4) author без title — обложка создаётся (бандл: addDocCover при this.cover)
  await exportEditorPdf(page, { cover: { author: "Только автор" }, timeoutMs: 5000 }, "1");
  call = (page.__printer()["onLog"] as Record<string, unknown>[])[2]!;
  assert.equal(call["cover"], "pdf_cover_1.svg");
  assert.equal(call["coverTitle"], "", "титул подставит бандл (l10n «Альбом чертежей»)");
  assert.equal(call["author"], "Только автор");
});

test("437 №4: настройки $Printer восстанавливаются после таймаута", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, autoDownload: false }); // download не придёт
  await assert.rejects(
    exportEditorPdf(page, { cover: { title: "Т" }, timeoutMs: 100 }, "1"),
    (e: McpError) => e.code === "TIMEOUT",
  );
  const P = page.__printer();
  assert.equal(P["cover"], "", "после таймаута cover сброшен");
  assert.equal(P["hideLegends"], 0);
  assert.ok((P["offCount"] as number) >= 1, "off() вызван при неудаче");
});

// ---------- №5: флаг projections ----------

test("437 №5: projections — явный выбор ставит флаг, умолчание — по наличию edges_prs", async () => {
  // явный выбор включает развёртки
  const p1page = makeFakePage({ editorPicks: ["a"], walls: 2 });
  const p1 = await exportEditorPdf(p1page, { sheets: ["a", "projections"], timeoutMs: 5000 }, "1");
  assert.equal((p1page.__printer()["onLog"] as Record<string, unknown>[])[0]!["projections"], 1);
  assert.ok(p1.sheets.includes("projections"));

  // явный выбор БЕЗ развёрток не ставит флаг
  const p2page = makeFakePage({ editorPicks: ["a"], walls: 2 });
  await exportEditorPdf(p2page, { sheets: ["a"], timeoutMs: 5000 }, "1");
  assert.equal((p2page.__printer()["onLog"] as Record<string, unknown>[])[0]!["projections"], 0);

  // умолчание: есть edges_prs → флаг 1, нет → 0
  const p3page = makeFakePage({ editorPicks: ["a"], walls: 2 });
  const p3 = await exportEditorPdf(p3page, { timeoutMs: 5000 }, "1", {
    model: { rooms2: { r1: { edges_prs: [{ oid: "x" }] } } },
  });
  assert.equal((p3page.__printer()["onLog"] as Record<string, unknown>[])[0]!["projections"], 1);

  const p4page = makeFakePage({ editorPicks: ["a"], walls: 2 });
  await exportEditorPdf(p4page, { timeoutMs: 5000 }, "1", { model: { rooms2: { r1: { edges_prs: [] } } } });
  assert.equal((p4page.__printer()["onLog"] as Record<string, unknown>[])[0]!["projections"], 0);
});

// ---------- №7: мьютекс страницы и эпоха download ----------

test("437 №7: два одновременных запроса сериализуются, каждый получает свой download", async () => {
  const counter = { inFlight: 0, maxInFlight: 0 };
  const page = makeFakePage({
    editorPicks: ["a"], walls: 2, evaluateDelayMs: 30, counter,
    downloads: [fakeDownload("first.pdf", pdfBuf(1)), fakeDownload("second.pdf", pdfBuf(2))],
  });
  const [r1, r2] = await Promise.all([
    exportEditorPdf(page, { timeoutMs: 5000 }, "1"),
    exportEditorPdf(page, { timeoutMs: 5000 }, "1"),
  ]);
  assert.equal(counter.maxInFlight, 1, `evaluate двух операций не пересекаются (максимум ${counter.maxInFlight})`);
  assert.deepEqual([r1.suggested_filename, r2.suggested_filename].sort(), ["first.pdf", "second.pdf"], "у операций свои download");
});

test("437 №7: download-эмиттер с предикатом эпохи не отдаёт чужое событие", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, autoDownload: false });
  // первая операция: download НЕ выдаём (таймаут)
  const first = exportEditorPdf(page, { timeoutMs: 150, isolateMs: 0 }, "1").catch((e: McpError) => e.code);
  await new Promise((r) => setTimeout(r, 30));
  // вторая операция стартует только после завершения первой (мьютекс),
  // поэтому эмулируем: дожидаемся таймаута, затем запускаем вторую и в неё
  // выдаём download второй операции
  assert.equal(await first, "TIMEOUT");
  const second = exportEditorPdf(page, { timeoutMs: 5000 }, "1");
  await new Promise((r) => setTimeout(r, 50));
  page.__emit(fakeDownload("second.pdf", pdfBuf(1)));
  const r2 = await second;
  assert.equal(r2.suggested_filename, "second.pdf");
});

test("437 №7: позднее событие после таймаута поглощается изоляцией и не попадает в следующий вызов", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, autoDownload: false });
  // «поздний» download первой операции приходит в t=200 мс — после её таймаута
  // (120 мс) и внутри окна изоляции (500 мс): потребляется и отменяется
  setTimeout(() => page.__emit(fakeDownload("late.pdf", pdfBuf(1))), 200);
  const first = exportEditorPdf(page, { timeoutMs: 120, isolateMs: 500 }, "1").catch((e: McpError) => e.code);
  const second = exportEditorPdf(page, { timeoutMs: 2000, isolateMs: 0 }, "1");
  await assert.rejects(
    second,
    (e: McpError) => e.code === "TIMEOUT",
    "чужой download не разрешает вторую операцию",
  );
  assert.equal(await first, "TIMEOUT");
});

// ---------- №3: граница до mkdir/chmod; отказ не меняет внешний каталог ----------

test("437 №3: умолчание через resolveExportPath — realpath-корень, каталог 0700", () => {
  // этап 481: свой временный HOME вместо рекурсивной очистки общего exports
  const home = freshHome();
  try {
    const res = resolveExportPath(undefined, "pdf", "obj-1");
    // абсолютный путь и realpath корня — один каталог (symlink каталога состояния
    // разрешён, realpath корня учитывается — ревью 436 №3)
    assert.equal(realpathSync(dirname(res.absolute)), res.realRoot);
    assert.equal(statSync(res.realRoot).mode & 0o777, 0o700);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("437 №3: подмена каталога во время ожидания download — отказ, внешний каталог не изменён", async () => {
  const home = freshHome();
  const outside = mkdtempSync(join(tmpdir(), "437-out-"));
  const outsideFile = join(outside, "keep.txt");
  try {
    writeFileSync(outsideFile, "данные");
    // ревью 443 follow-up: начальный режим отличим от приватного (0755) — сравнение
    // ловит и лишний chmod(0700), а не только состав файлов
    chmodSync(outside, 0o755);
    const beforeMode = statSync(outside).mode & 0o777;

    mkdirSync(EXPORTS_DIR, { recursive: true });
    // на момент resolve каталог назначения — обычный каталог; подмена случается
    // «во время download» (хук после запуска экспорта)
    mkdirSync(join(EXPORTS_DIR, "sub"));
    const page = makeFakePage({
      editorPicks: ["a"], walls: 2,
      afterSetup: () => {
        rmSync(join(EXPORTS_DIR, "sub"), { recursive: true, force: true });
        symlinkSync(outside, join(EXPORTS_DIR, "sub"));
      },
    });
    const p = await exportEditorPdf(page, { out_path: "sub/x.pdf", timeoutMs: 5000 }, "1");
    // подмена уже случилась «во время download» — публикация обязана отказать
    await assert.rejects(async () => publishExport(p), (e: McpError) => e.code === "INVALID_ARGUMENT");
    // внешний каталог: режим и состав не изменились, файлов экспорта нет
    assert.equal(statSync(outside).mode & 0o777, beforeMode);
    assert.deepEqual(readdirSync(outside), ["keep.txt"]);
    assert.equal(readFileSync(outsideFile, "utf8"), "данные");
    assert.ok(!existsSync(join(outside, "x.pdf")));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("437 №3: отсутствие каталога назначения не считается отказом проверки (проверка поднимается к корню)", async () => {
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    const page = makeFakePage({ editorPicks: ["a"], walls: 2 });
    const p = await exportEditorPdf(page, { out_path: "2026/11/x.pdf", timeoutMs: 5000 }, "1");
    const res = publishExport(p); // подкаталоги создаются только здесь (0700)
    assert.equal(existsSync(res.path), true);
    assert.equal(statSync(join(EXPORTS_DIR, "2026")).mode & 0o777, 0o700);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("437 №3: TOCTOU-подмена между подготовкой и публикацией ловится fsCheckCalls", async () => {
  const home = freshHome();
  const outside = mkdtempSync(join(tmpdir(), "437-out2-"));
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    const page = makeFakePage({ editorPicks: ["a"], walls: 2 });
    const p = await exportEditorPdf(page, { out_path: "deep/x.pdf", timeoutMs: 5000 }, "1");
    const real = fsCheckCalls.realpathSync;
    // подмена корня exports на внешний каталог ровно между операциями
    fsCheckCalls.realpathSync = ((p2: unknown) =>
      String(p2).startsWith(outside) ? real(p2 as string) : outside) as typeof real;
    try {
      await assert.rejects(async () => publishExport(p), (e: McpError) => e.code === "INVALID_ARGUMENT");
      assert.deepEqual(readdirSync(outside), [], "внешний каталог пуст — запись не состоялась");
    } finally {
      fsCheckCalls.realpathSync = real;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------- №10: целостность PNG и фактический лист ----------

test("437 №10: усечённый PNG — отказ; полный — проходит; без sheet ответ называет активный лист", async () => {
  // усечённый: подпись + IHDR без данных и IEND — экспорт отклоняется
  const badPage = makeFakePage({
    walls: 2, plan: "a",
    downloads: [fakeDownload("cut.png", pngBuf().subarray(0, 9))],
  });
  await assert.rejects(
    exportEditorPng(badPage, { timeoutMs: 5000 }, "1"),
    (e: McpError) => e.code === "SITE_ERROR" && /целый PNG/.test(e.message),
  );
  // полный PNG проходит; без sheet ответ содержит фактический активный лист
  const page = makeFakePage({
    walls: 2, plan: "water",
    downloads: [fakeDownload("plan.png", pngBuf(100, 80))],
  });
  const p = await exportEditorPng(page, { timeoutMs: 5000 }, "1");
  assert.deepEqual(p.sheets, ["water"], "без sheet ответ содержит фактический активный лист");
  assert.deepEqual(p.png, { width: 100, height: 80 });
});

// ---------- №11: гард пустого проекта — только PDF ----------

test("437 №11: PNG без стен и колонн (только предмет) — работает; PDF — INVALID_ARGUMENT", async () => {
  const pngPage = makeFakePage({ walls: 0, pillars: 0, editorPicks: [] });
  const p = await exportEditorPng(pngPage, { sheet: "a", timeoutMs: 5000 }, "1");
  assert.deepEqual(p.sheets, ["a"]);

  const pdfPage = makeFakePage({ walls: 0, pillars: 0, editorPicks: [] });
  await assert.rejects(
    exportEditorPdf(pdfPage, { timeoutMs: 5000 }, "1"),
    (e: McpError) => e.code === "INVALID_ARGUMENT" && /нет стен и колонн/.test(e.message),
  );
});

// ---------- №6: старые имена навигации ----------

test("437 №6: switchSheetInPage — данные проверяются в vm-контексте с навигацией", async () => {
  // навигация страницы: старые имена (data-plan)
  const clicked: string[] = [];
  const w: Record<string, unknown> = {
    plan: "a",
    $Project: { setPlanName: (n: string) => { w["plan"] = n; } },
  };
  const items = [
    { dataset: { plan: "init" }, classList: { contains: (t: string) => t === "plan_init" }, click: () => clicked.push("init") },
    { dataset: { plan: "break_walls" }, classList: { contains: (t: string) => t === "plan_break_walls" }, click: () => clicked.push("break_walls") },
    { dataset: { plan: "waterplan" }, classList: { contains: (t: string) => t === "plan_waterplan" }, click: () => clicked.push("waterplan") },
    { dataset: { plan: "furniture" }, classList: { contains: (t: string) => t === "plan_furniture" }, click: () => clicked.push("furniture") },
  ];
  w["document"] = { querySelectorAll: () => items };
  w["window"] = w;
  const context = vm.createContext(w);
  const { switchSheetInPage } = await import("../../src/editor/adapter.ts");
  // ключ water → клик по старому имени waterplan (класс plan_water не найдётся)
  const r1 = vm.runInContext(`(${switchSheetInPage.toString()})("water")`, context);
  assert.equal(r1, "click");
  assert.deepEqual(clicked, ["waterplan"]);
  // ключ a → init
  const r2 = vm.runInContext(`(${switchSheetInPage.toString()})("a")`, context);
  assert.equal(r2, "click");
  assert.deepEqual(clicked, ["waterplan", "init"]);
  // ключ b → break_walls
  const r3 = vm.runInContext(`(${switchSheetInPage.toString()})("b")`, context);
  assert.equal(r3, "click");
  assert.deepEqual(clicked, ["waterplan", "init", "break_walls"]);
});

// ---------- minor 8: механика pageEditDigest ----------

test("437 minor 8: pageEditDigest видит мутацию страницы (координата стены, props предмета)", () => {
  const base = {
    window: {
      WALLS: { w1: { id: "w1", p1: { x: 0, y: 0 }, p2: { x: 100, y: 0 }, depth: 10, plan: "a", sectors: {} } },
      ITEMS: { i1: { id: "i1", props: { name: "sofa", plan: { furniture: 1 } } } },
      PILLARS: {}, ROOMS2: {}, COMMENTS: {}, PIPES: {}, PIPES_HEAT: {}, SHIELDS: {},
    },
    JSON, Object,
  } as unknown as { window: Record<string, unknown>; JSON: JSON; Object: ObjectConstructor };
  const ctx = vm.createContext(base);
  const d1 = vm.runInContext(`(${pageEditDigestInPage.toString()})()`, ctx) as string;
  // двигаем стену
  (base.window["WALLS"] as Record<string, Record<string, unknown>>)["w1"]!["p2"] = { x: 200, y: 0 };
  const d2 = vm.runInContext(`(${pageEditDigestInPage.toString()})()`, ctx) as string;
  assert.notEqual(d1, d2, "сдвиг стены меняет снимок страницы");
  // меняем редактируемое поле предмета (план)
  (base.window["WALLS"] as Record<string, Record<string, unknown>>)["w1"]!["p2"] = { x: 100, y: 0 };
  ((base.window["ITEMS"] as Record<string, { props: Record<string, unknown> }>)["i1"]!)["props"] = { name: "sofa", plan: { a: 1 } };
  const d3 = vm.runInContext(`(${pageEditDigestInPage.toString()})()`, ctx) as string;
  assert.notEqual(d1, d3, "мутация плана предмета меняет снимок страницы");
  // дозаполнение редактором служебных полей props — НЕ мутация для снимка
  ((base.window["ITEMS"] as Record<string, { props: Record<string, unknown> }>)["i1"]!)["props"] = { name: "sofa", plan: { a: 1 }, rotated: 0, id_room: "r1" };
  const d4 = vm.runInContext(`(${pageEditDigestInPage.toString()})()`, ctx) as string;
  assert.equal(d4, d3, "служебные поля props (rotated/id_room) не входят в снимок");
});
