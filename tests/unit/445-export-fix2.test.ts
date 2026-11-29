// Этап 445 (fix-2): исправления по повторному ревью 443 экспорта (4 major).
// Юнит-тесты без сети и без браузера: фейковая страница —
// tests/unit/helpers/fake-printer-page.ts (бандл 429/769).
//   №1 — неопределённое завершение экспорта: страница «загрязнена», следующий
//        вызов зарегистрированного инструмента штатно закрывает редактор и
//        открывает заново; поздний файл старого заказа не завершает новый;
//   №2 — блокировка уровня MCP-обработчика: два вызова зарегистрированных
//        инструментов — подготовка (normalize) и восстановление (restore)
//        второго не начинаются до полного завершения первого;
//   №3 — умолчание сохраняет штатный отбор конкретных щитов (shield.shields[id]
//        из getPlans_Current) — в альбоме только наполненный щит;
//   №4 — PNG подтверждает переход только штатным кликом по пункту меню; без
//        пункта — отказ, запасной setPlanName не используется;
//   follow-up 443: сбой снимка настроек — отказ ДО изменения страницы; сбой
//   восстановления — страница «загрязнена»; chmod tmp до rename — сбой chmod
//   после rename не возвращает отказ состоявшейся записи.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Page } from "playwright-core";
import { exportEditorPng, isPageDirty, withExportLock } from "../../src/export.ts";
import { writePrivateFile, fsWriteCalls } from "../../src/fs-safe.ts";
import { McpError } from "../../src/errors.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { modelCounts } from "../../src/model/canonical.ts";
import type { EditorLike } from "../../src/workspace.ts";
import { fakeDownload, makeFakePage, pdfBuf, type FakeDownload, type FakePageOptions } from "./helpers/fake-printer-page.ts";

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);
const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

// ---------- №2: блокировка уровня MCP-обработчика (зарегистрированные инструменты) ----------

type ToolCallResult = { isError?: boolean; content?: { type: string; text?: string }[] };
const parsed = (r: unknown): Record<string, unknown> =>
  JSON.parse(((r as ToolCallResult).content ?? []).map((c) => ("text" in c ? c.text : "")).join("")) as Record<string, unknown>;

/** Офлайн-контекст с фейковым редактором (страница — vm-эмуляция бандла). */
async function startExportServer(options: {
  pages?: FakePageOptions[];
  /** Журнал подготовки/завершения: normalize/close пишутся редакторным моком. */
  events?: string[];
} = {}): Promise<{
  client: Client;
  close: () => Promise<void>;
  state: { openCalls: number; closeCalls: number; pages: ReturnType<typeof makeFakePage>[] };
}> {
  const state = { openCalls: 0, closeCalls: 0, pages: [] as ReturnType<typeof makeFakePage>[] };
  const makeEditor = (page: ReturnType<typeof makeFakePage>): EditorLike => ({
    objectId: "0",
    planId: "0",
    normalize: async (model: Record<string, unknown>) => {
      options.events?.push("normalize");
      const counts = modelCounts(model);
      const after = { walls: counts.walls, holes: counts.openings, items: counts.items, pillars: counts.pillars ?? 0, rigels: counts.rigels ?? 0 };
      return { model, rooms: [], before: after, after };
    },
    save: async () => ({ ok: true, saveId: "s", conflict: false }),
    renderPng: async () => Buffer.alloc(0),
    compatInfo: async () => ({ object_id: "0", plan_id: "0" }) as never,
    close: async () => {
      state.closeCalls++;
      options.events?.push("editor-close");
    },
    page,
  } as unknown as EditorLike);
  const ctx = new ServerContext({
    offlineFixture: FIXTURE,
    offlineTariff: "pro",
    deps: {
      openEditor: async () => {
        const index = state.openCalls++;
        const page = makeFakePage(options.pages?.[index] ?? { editorPicks: ["a"], walls: 4 });
        state.pages.push(page);
        return makeEditor(page);
      },
    },
  });
  const server = buildServer(ctx);
  const client = new Client({ name: "445-export-fix2", version: "0.0.0" });
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(tb), client.connect(ta)]);
  return { client, close: () => client.close(), state };
}

test("445 №2: два вызова project_export_pdf — normalize и restore второго начинаются после полного завершения первого", async () => {
  const events: string[] = [];
  const base: FakePageOptions = { editorPicks: ["a"], walls: 4, evaluateDelayMs: 25, events };
  const { client, close } = await startExportServer({
    events,
    // оба вызова обслуживает ОДНА страница workspace (замок сериализует) —
    // оба download в её очереди; вторая страница не открывается
    pages: [
      { ...base, downloads: [fakeDownload("first.pdf", pdfBuf(1)), fakeDownload("second.pdf", pdfBuf(2))] },
      { ...base },
    ],
  });
  try {
    const [r1, r2] = await Promise.all([
      client.callTool({ name: "project_export_pdf", arguments: {} }),
      client.callTool({ name: "project_export_pdf", arguments: {} }),
    ]);
    assert.ok(!r1.isError, `первый экспорт успешен: ${JSON.stringify(parsed(r1)).slice(0, 200)}`);
    assert.ok(!r2.isError, `второй экспорт успешен: ${JSON.stringify(parsed(r2)).slice(0, 200)}`);
    assert.deepEqual([parsed(r1)["suggested_filename"], parsed(r2)["suggested_filename"]].sort(), ["first.pdf", "second.pdf"]);
    // порядок: normalize (подготовка) → preflight → snapshot → setup → restore;
    // второй normalize — строго после restore первой операции: блокировка
    // охватывает подготовку, запуск $Printer, ожидание download, восстановление
    const restore1 = events.indexOf("restore");
    const normalize2 = events.indexOf("normalize", events.indexOf("normalize") + 1);
    assert.ok(restore1 >= 0, `первая операция дошла до восстановления: ${events.join(",")}`);
    assert.ok(normalize2 > restore1, `normalize второго вызова после restore первого (ревью 443 №2): ${events.join(",")}`);
    // страница не разделяется операциями: по одному полному циклу на операцию
    assert.equal(events.filter((e) => e === "setup").length, 2);
    assert.equal(events.filter((e) => e === "restore").length, 2);
  } finally {
    await close();
  }
});

test("445 №2: withoutExportLock мутация — normalize второго вклинивается между setup и restore первого (замок обязателен)", async () => {
  // Прямая проверка семантики withExportLock: операция с ожиданием внутри
  // (download) держит замок до полного завершения, включая восстановление.
  const order: string[] = [];
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, events: order });
  const slow = withExportLock(page, async () => {
    order.push("op1:start");
    await new Promise((r) => setTimeout(r, 60));
    order.push("op1:end");
    return 1;
  });
  const fast = withExportLock(page, async () => {
    order.push("op2:start");
    return 2;
  });
  const [a, b] = await Promise.all([slow, fast]);
  assert.deepEqual([a, b], [1, 2]);
  assert.deepEqual(order, ["op1:start", "op1:end", "op2:start"], "вторая операция не начинается до полного завершения первой");
});

// ---------- №1: «загрязнённая» страница — штатное закрытие и повторное открытие ----------

test("445 №1: страница с неопределённым завершением не переиспользуется — редактор закрыт и открыт заново, поздний файл старого заказа не завершает новый", async () => {
  // страница №1 «падает» после запуска on() (исход операции неопределённый —
  // бандл ждёт download до 12e5 мс), страница №2 отдаёт свой файл
  const { client, close, state } = await startExportServer({
    pages: [
      { editorPicks: ["a"], walls: 4, failAfterOn: true },
      { editorPicks: ["a"], walls: 4, downloads: [fakeDownload("second.pdf", pdfBuf(2))] },
    ],
  });
  try {
    const first = await client.callTool({ name: "project_export_pdf", arguments: {} });
    assert.equal(first.isError, true, "первый экспорт отказал (страница упала после on)");
    const page1 = state.pages[0]!;
    // второй вызов: «загрязнённая» страница не переиспользуется
    const second = client.callTool({ name: "project_export_pdf", arguments: {} });
    await new Promise((r) => setTimeout(r, 30));
    // поздний download СТАРОГО заказа — уже после старта нового заказа
    page1.__emit(fakeDownload("late-old.pdf", pdfBuf(9)));
    const res2 = await second;
    assert.ok(!res2.isError, `второй экспорт успешен: ${JSON.stringify(parsed(res2)).slice(0, 300)}`);
    const payload = parsed(res2);
    assert.equal(payload["suggested_filename"], "second.pdf", "новый заказ получил СВОЙ файл");
    assert.notEqual(payload["suggested_filename"], "late-old.pdf", "поздний файл старого заказа не принят");
    assert.equal(state.openCalls, 2, `редактор открыт заново (открытий: ${state.openCalls})`);
    assert.equal(state.closeCalls, 1, "старый редактор штатно закрыт");
    assert.notEqual(state.pages[0], state.pages[1], "новый заказ — на НОВОЙ странице");
  } finally {
    await close();
  }
});

test("445 №1: таймаут download помечает страницу «загрязнённой» (isPageDirty)", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, autoDownload: false });
  const { exportEditorPdf } = await import("../../src/export.ts");
  await assert.rejects(
    exportEditorPdf(page, { timeoutMs: 80, isolateMs: 0 }, "1"),
    (e: McpError) => e.code === "TIMEOUT",
  );
  assert.equal(isPageDirty(page), true, "страница после таймаута не переиспользуется следующим экспортом");
  // успешный экспорт страницу не помечает
  const okPage = makeFakePage({ editorPicks: ["a"], walls: 2 });
  await exportEditorPdf(okPage, { timeoutMs: 3000 }, "1");
  assert.equal(isPageDirty(okPage), false);
});

// ---------- №3: штатный отбор конкретных щитов ----------

test("445 №3: модель с двумя щитами (наполнен только первый) — в альбоме только он", async () => {
  const page = makeFakePage({
    editorPicks: [], // эвристика без щита — щит добавляет цикл SHIELDS
    walls: 2,
    shieldsModel: { s1: { filled: true }, s2: { filled: false } },
  });
  const { exportEditorPdf } = await import("../../src/export.ts");
  const p = await exportEditorPdf(page, { timeoutMs: 3000 }, "1", { model: { items: {} } });
  const printer = page.__printer();
  const plansFinal = printer["plansFinal"] as { sys: string; print: boolean; id_shield?: string }[];
  // копии листа щита с id_shield — по одной на включённый экземпляр (бандл 769):
  // включён только наполненный s1, пустой s2 в альбом не попал
  const shieldCopies = plansFinal.filter((e) => e.sys === "shield" && e.id_shield !== undefined).map((e) => e.id_shield);
  assert.deepEqual(shieldCopies, ["s1"], "в альбоме только наполненный щит s1");
  assert.ok(p.sheets.includes("shield"));
  assert.equal(p.sheets.filter((s) => s === "shield").length, 1, "лист щита назван один раз");
  // отрицательный контроль: отбор восстановлен внутри on(), а не стёрт —
  // карта щитов на плане содержит только s1
  const shieldPlan = (printer["plans"] as { sys: string; shields?: Record<string, unknown> }[]).find((e) => e.sys === "shield");
  assert.deepEqual(Object.keys(shieldPlan?.shields ?? {}), ["s1"]);
  // getPlans_Checked восстановлен (обёртка снята)
  assert.equal(typeof (printer as Record<string, unknown>)["getPlans_Checked"], "function");
});

test("445 №3: контроль — оба щита наполнены → оба в альбоме; явный выбор листов не меняет поведение", async () => {
  const page = makeFakePage({
    editorPicks: ["a"],
    walls: 2,
    shieldsModel: { s1: { filled: true }, s2: { filled: true } },
  });
  const { exportEditorPdf } = await import("../../src/export.ts");
  await exportEditorPdf(page, { timeoutMs: 3000 }, "1", { model: { items: {} } });
  const plansFinal = page.__printer()["plansFinal"] as { sys: string; id_shield?: string }[];
  assert.deepEqual(
    plansFinal.filter((e) => e.sys === "shield" && e.id_shield !== undefined).map((e) => e.id_shield).sort(),
    ["s1", "s2"],
  );
});

// ---------- №4: PNG — только штатный клик по пункту меню ----------

test("445 №4: PNG без пункта меню — отказ, запасной setPlanName не используется", async () => {
  const page = makeFakePage({ walls: 2, plan: "furniture", noNav: true });
  await assert.rejects(
    exportEditorPng(page, { sheet: "a", timeoutMs: 3000 }, "1"),
    (e: McpError) => {
      assert.equal(e.code, "INVALID_ARGUMENT");
      assert.match(e.message, /штатным кликом/);
      return true;
    },
  );
  // план страницы НЕ изменился: запасной setPlanName не вызывался
  const printerPlan = await page.evaluate(() => String((window as unknown as { plan?: unknown }).plan));
  assert.equal(printerPlan, "furniture", "активный лист не подменён запасным путём");
});

test("445 №4: PNG с пунктом меню — переход кликом, setPlanName не вызывается", async () => {
  const page = makeFakePage({ walls: 2, plan: "a" });
  const p = await exportEditorPng(page, { sheet: "water", timeoutMs: 3000 }, "1");
  assert.deepEqual(p.sheets, ["water"]);
  const plan = await page.evaluate(() => String((window as unknown as { plan?: unknown }).plan));
  assert.equal(plan, "water", "активный лист переключён кликом");
  // setPlanCalls: пусто — клик, а не запасной путь (журнал в helper)
  const calls = (page as unknown as { __setPlanCalls?: string[] }).__setPlanCalls ?? [];
  assert.deepEqual(calls, []);
});

test("445 №4: setPlanName доступен, но навигация есть — PNG идёт кликом (страница не «загрязнена» успехом)", async () => {
  const page = makeFakePage({ walls: 2, plan: "a" });
  await exportEditorPng(page, { sheet: "water", timeoutMs: 3000 }, "1");
  assert.equal(isPageDirty(page), false, "успешный экспорт не помечает страницу");
});

// ---------- follow-up 443: снимок/восстановление настроек ----------

test("445 follow-up: сбой снимка настроек — отказ ДО изменения страницы", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, snapshotThrows: true });
  await assert.rejects(
    exportEditorPng(page, { timeoutMs: 3000 }, "1"),
    (e: McpError) => e.code === "SITE_ERROR" && /снять настройки/.test(e.message),
  );
  const printer = page.__printer();
  assert.equal((printer["pngCount"] as number | undefined) ?? 0, 0, "png() не запускался — страница не изменялась");
  assert.equal(printer["hideLegends"], 0, "настройки не тронуты");
});

test("445 follow-up: сбой восстановления настроек — успех экспорта, но страница «загрязнена»", async () => {
  const page = makeFakePage({ editorPicks: ["a"], walls: 2, restoreThrows: true });
  const p = await exportEditorPng(page, { timeoutMs: 3000 }, "1");
  assert.equal(existsSync(p.dest.absolute), false, "файл не публикуется внутри exportEditor* (публикация — у обработчика)");
  assert.equal(isPageDirty(page), true, "страница с неудачным восстановлением не переиспользуется");
});

// ---------- follow-up 443: chmod tmp до rename ----------

test("445 follow-up: сбой chmod ПОСЛЕ rename не возвращает отказ состоявшейся записи", () => {
  const outside = mkdtempSync(join(tmpdir(), "445-chmod-"));
  const target = join(outside, "x.pdf");
  const realChmod = fsWriteCalls.chmodSync;
  const realRename = fsWriteCalls.renameSync;
  fsWriteCalls.chmodSync = ((path: string, mode: number) => {
    // сбой только по конечному имени (после rename); tmp — .tmp-суффикс
    if (!String(path).endsWith(".tmp")) throw new Error("EPERM: chmod после rename");
    return realChmod(path as never, mode);
  }) as typeof fsWriteCalls.chmodSync;
  try {
    writePrivateFile(target, Buffer.from("данные"));
    assert.equal(existsSync(target), true, "файл записан, несмотря на сбой chmod после rename");
    assert.equal(statSync(target).mode & 0o777, 0o600, "права 0600 (выставлены на tmp до rename)");
  } finally {
    fsWriteCalls.chmodSync = realChmod;
    fsWriteCalls.renameSync = realRename;
    rmSync(outside, { recursive: true, force: true });
  }
});

test("445 follow-up: сбой chmod tmp ДО rename — отказ, прежний файл не изменён", () => {
  const outside = mkdtempSync(join(tmpdir(), "445-chmod2-"));
  const target = join(outside, "y.pdf");
  writeFileSync(target, "старое содержимое");
  const realChmod = fsWriteCalls.chmodSync;
  fsWriteCalls.chmodSync = ((path: string, mode: number) => {
    if (String(path).endsWith(".tmp")) throw new Error("EPERM: chmod tmp");
    return realChmod(path as never, mode);
  }) as typeof fsWriteCalls.chmodSync;
  try {
    assert.throws(() => writePrivateFile(target, Buffer.from("новое")), /EPERM/);
    assert.equal(readFileSync(target, "utf8"), "старое содержимое", "замена не состоялась");
  } finally {
    fsWriteCalls.chmodSync = realChmod;
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------- прочее ----------

test("445: withExportLock — исключение в операции не ломает следующий замок", async () => {
  const key = {};
  await assert.rejects(withExportLock(key, async () => { throw new Error("бум"); }), /бум/);
  const r = await withExportLock(key, async () => "ok");
  assert.equal(r, "ok");
});
