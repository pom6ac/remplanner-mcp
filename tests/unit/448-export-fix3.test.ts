// Этап 448 (fix-3): финальные исправления по ревью 447 экспорта (2 major).
// Юнит-тесты без сети и без браузера: фейковая страница —
// tests/unit/helpers/fake-printer-page.ts (бандл 429/769).
//   M1 — потерянный клик PNG: подготовка PNG с заданным листом подавляет
//        автопереход редактора на лист из cookie (do_change_plan:false в обоих
//        restore restoreDrawCopy; флаг протянут handler → prepareExportEditor →
//        normalize → __remplanner_arg.noChangePlan); клик повторяется после
//        снятия гарда plan_change (change_group отклоняет клик у занятого
//        редактора); переход подтверждается ОДНОВРЕМЕННО plan + активный пункт +
//        снятие гарда. Фейк моделирует гард: имя больше не присваивается
//        синхронно безусловно.
//   M2 — PDF переносит прежний отбор щитов: перед getPlans_Current карта
//        shields очищается вместе с print (как on()); самосброс карты убран из
//        фейка getPlans_Current; два экспорта на одной странице с изменением
//        наполнения двух щитов → во втором альбоме только новый щит.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { exportEditorPdf, exportEditorPng } from "../../src/export.ts";
import { PAGE } from "../../src/editor/inject.js";
import { buildHandle } from "../../src/editor/adapter.ts";
import { McpError } from "../../src/errors.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { modelCounts } from "../../src/model/canonical.ts";
import type { EditorLike } from "../../src/workspace.ts";
import { makeFakePage } from "./helpers/fake-printer-page.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "anon-rect-4000x3000.json");

// ---------- M1: подавление автоперехода из cookie в restoreDrawCopy ----------

/** restoreDrawCopy в vm-песочнице: $Project.restore записывает вызовы. */
async function runRestoreDrawCopy(noChangePlan: boolean): Promise<{ restoreOpts: unknown[] }> {
  const restoreOpts: unknown[] = [];
  const counters = { setPlan: 0 };
  const w = {
    __remplanner_arg: { model: { walls: {} }, waitMs: 5, noChangePlan },
    WALLS: {}, ITEMS: {}, PILLARS: {}, RIGELS: {}, ROOMS1: {}, ROOMS2: {},
    $Project: {
      restore: (m: unknown, o: unknown) => { restoreOpts.push({ model: m, opts: o }); },
      draw: () => {},
      setPlanName: () => { counters.setPlan++; },
      backupPlan: () => {},
      restorePlan: () => {},
      copyRooms1: () => {},
    },
    project: {
      copy: () => ({ walls: {} }),
      localSave: () => {},
    },
  };
  const sandbox = { window: w, JSON, Object, Promise, setTimeout, Array };
  const promise = vm.runInContext(`(${PAGE.restoreDrawCopy})`, vm.createContext(sandbox), { timeout: 5000 }) as Promise<unknown>;
  await promise;
  return { restoreOpts };
}

test("448 M1: restoreDrawCopy с noChangePlan — оба restore с do_change_plan:false (автопереход из cookie подавлен)", async () => {
  const { restoreOpts } = await runRestoreDrawCopy(true);
  assert.equal(restoreOpts.length, 2, "оба restore подготовительного цикла (старт и finally)");
  for (const call of restoreOpts) {
    const opts = (call as { opts: Record<string, unknown> }).opts;
    assert.equal(opts["do_change_plan"], false, `restore c do_change_plan:false (${JSON.stringify(opts)})`);
    assert.equal(opts["reset"], 1);
  }
});

test("448 M1: restoreDrawCopy без noChangePlan — restore без do_change_plan (семантика остальных потребителей normalize не изменена)", async () => {
  const { restoreOpts } = await runRestoreDrawCopy(false);
  assert.equal(restoreOpts.length, 2);
  for (const call of restoreOpts) {
    const opts = (call as { opts: Record<string, unknown> }).opts;
    assert.equal(opts["do_change_plan"], undefined, "опция не передаётся — поведение бандла по умолчанию");
    assert.equal(opts["reset"], 1);
  }
});

// ---------- M1: флаг протянут адаптером в __remplanner_arg ----------

const COMPAT = { global_version: "1", planner_version: "3", bundles: [], object_id: "123", plan_id: "1",
  present: { WALLS: true, ROOMS2: true, restore: true, draw: true, copy: true, save: true, canvas: true, wall_link1: true, wall_link2: true, wall_calc: true } };

test("448 M1: normalize c suppressCookiePlan кладёт noChangePlan в __remplanner_arg; без опции — false", async () => {
  let arg: unknown;
  const page = {
    async evaluate(fn: string | ((a: unknown) => unknown), a?: unknown): Promise<unknown> {
      if (typeof fn === "function") { arg = a; return {}; } // установка window.__remplanner_arg
      const src = String(fn);
      if (src.includes("$Project.restore")) {
        return { copy: {}, rooms: [], before: { walls: 0, holes: 0, items: 0 }, after: { walls: 0, holes: 0, items: 0 } };
      }
      return {};
    },
    async waitForTimeout(): Promise<void> {},
  };
  const handle = buildHandle(page as never, { close: async () => {} }, "123", "1", COMPAT as never, { acquire: async () => {} });
  await handle.normalize({} as never, undefined, { suppressCookiePlan: true });
  assert.equal((arg as { noChangePlan?: boolean }).noChangePlan, true, "адаптер передал noChangePlan:true");
  await handle.normalize({} as never);
  assert.equal((arg as { noChangePlan?: boolean }).noChangePlan, false, "без опции флаг false — прежнее поведение");
});

// ---------- M1: клик при занятом редакторе — повтор после снятия гарда ----------

test("448 M1: занятый редактор (гард plan_change) — клик только после снятия гарда, png() на целевом листе", async () => {
  const events: string[] = [];
  const page = makeFakePage({ walls: 2, plan: "water", planChangeMs: 40, busyPlanChangeMs: 350, events });
  let clicks: string[] = [];
  const p = await exportEditorPng(page, { sheet: "a", timeoutMs: 8000 }, "1");
  assert.deepEqual(p.sheets, ["a"]);
  const printer = page.__printer();
  assert.equal(printer["pngPlan"], "a", "в момент png() активен целевой лист");
  clicks = events.filter((e) => e === "switchSheet");
  assert.ok(clicks.length >= 1, "штатный клик выполнен");
  assert.ok(events.filter((e) => e === "navState").length >= 2, "свободная навигация ожидалась до клика (гард снят)");
  assert.ok(events.indexOf("switchSheet") > events.indexOf("navState"), "клик после ожидания свободной навигации");
});

// ---------- M1: отложенное восстановление waterplan из cookie (a кратко виден) ----------

test("448 M1: отложенный переход на waterplan после клика (a кратко виден) — экспорт повтором клика завершается на листе a", async () => {
  const events: string[] = [];
  // сценарий живой пробы: PNG water → PNG a подряд; после restore из cookie
  // отложенный change_group возвращает waterplan, до этого кратко виден "a"
  const page = makeFakePage({
    walls: 2,
    plan: "water",
    planChangeMs: 40,
    cookieRestore: { plan: "water", via: "a", delayMs: 60, guardMs: 350 },
    events,
  });
  const p = await exportEditorPng(page, { sheet: "a", timeoutMs: 8000 }, "1");
  assert.deepEqual(p.sheets, ["a"]);
  const printer = page.__printer();
  assert.equal(printer["pngPlan"], "a", "png() вызван на целевом листе, а не на вернувшемся waterplan");
  const clicks = events.filter((e) => e === "switchSheet").length;
  assert.ok(clicks >= 2, `перебитый клик повторён (кликов: ${clicks}; журнал: ${events.join(",")})`);
  const plan = await page.evaluate(() => String((window as unknown as { plan?: unknown }).plan));
  assert.equal(plan, "a");
});

// ---------- M1: цепочка обработчика — pngSheet включает подавление, PDF — нет ----------

type ToolCallResult = { isError?: boolean; content?: { type: string; text?: string }[] };

async function startExportServer(): Promise<{
  client: Client;
  close: () => Promise<void>;
  normalizeOpts: () => (unknown | undefined)[];
}> {
  const normalizeOpts: (unknown | undefined)[] = [];
  const ctx = new ServerContext({
    offlineFixture: FIXTURE,
    offlineTariff: "pro",
    deps: {
      openEditor: async () => {
        const page = makeFakePage({ editorPicks: ["a"], walls: 4 });
        return {
          objectId: "0",
          planId: "0",
          normalize: async (model: Record<string, unknown>, _waitMs?: number, opts?: unknown) => {
            normalizeOpts.push(opts);
            const counts = modelCounts(model);
            const after = { walls: counts.walls, holes: counts.openings, items: counts.items, pillars: counts.pillars ?? 0, rigels: counts.rigels ?? 0 };
            return { model, rooms: [], before: after, after };
          },
          save: async () => ({ ok: true, saveId: "s", conflict: false }),
          renderPng: async () => Buffer.alloc(0),
          compatInfo: async () => ({ object_id: "0", plan_id: "0" }) as never,
          close: async () => {},
          page,
        } as unknown as EditorLike;
      },
    },
  });
  const server = buildServer(ctx);
  const client = new Client({ name: "448-export-fix3", version: "0.0.0" });
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(tb), client.connect(ta)]);
  return { client, close: () => client.close(), normalizeOpts: () => normalizeOpts };
}

test("448 M1: MCP project_export_png с sheet — prepareExportEditor передаёт suppressCookiePlan; PDF — нет", async () => {
  const { client, close, normalizeOpts } = await startExportServer();
  try {
    const png = await client.callTool({ name: "project_export_png", arguments: { sheet: "a" } });
    assert.ok(!png.isError, `PNG успешен: ${JSON.stringify((png as ToolCallResult).content).slice(0, 200)}`);
    const pdf = await client.callTool({ name: "project_export_pdf", arguments: {} });
    assert.ok(!pdf.isError, `PDF успешен: ${JSON.stringify((pdf as ToolCallResult).content).slice(0, 200)}`);
    assert.equal(normalizeOpts().length, 2);
    assert.deepEqual(normalizeOpts()[0], { suppressCookiePlan: true }, "PNG с листом подавляет автопереход из cookie");
    assert.deepEqual(normalizeOpts()[1], { suppressCookiePlan: false }, "PDF — прежнее поведение normalize");
  } finally {
    await close();
  }
});

// ---------- M2: повторный PDF не переносит прежний отбор щитов ----------

test("448 M2: два экспорта на одной странице, наполнение щитов изменилось s1→s2 — во втором альбоме только s2", async () => {
  // mutable: наполнение щитов меняется МЕЖДУ заказами (модель страницы та же)
  const shieldsModel: Record<string, { filled?: boolean }> = { s1: { filled: true }, s2: { filled: false } };
  const page = makeFakePage({
    editorPicks: [], // эвристика без щита — щит добавляет цикл SHIELDS
    walls: 2,
    shieldsModel,
  });
  // первый заказ: наполнен s1
  await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model: { items: {} } });
  const idShieldsOf = (): string[] => {
    const plansFinal = page.__printer()["plansFinal"] as { sys: string; id_shield?: string }[];
    return plansFinal.filter((e) => e.sys === "shield" && e.id_shield !== undefined).map((e) => e.id_shield!);
  };
  assert.deepEqual(idShieldsOf(), ["s1"], "первый альбом: только наполненный s1");
  // наполнение изменилось: s1 опустел, наполнился s2 (print сброшен адаптером)
  shieldsModel.s1!.filled = false;
  shieldsModel.s2!.filled = true;
  // второй заказ НА ТОЙ ЖЕ странице
  const p2 = await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model: { items: {} } });
  assert.deepEqual(idShieldsOf(), ["s2"], `второй альбом: только s2 (опустевший s1 не переносится)`);
  assert.ok(p2.sheets.includes("shield"));
  // карта отбора на плане щита — только s2 (очищена перед getPlans_Current, как on());
  // сравнение по ключам/значениям — объект создан в vm-контексте страницы
  const shieldPlan = (page.__printer()["plans"] as { sys: string; shields?: Record<string, unknown> }[]).find((e) => e.sys === "shield");
  assert.deepEqual(Object.keys(shieldPlan?.shields ?? {}), ["s2"]);
  assert.equal((shieldPlan?.shields as Record<string, unknown> | undefined)?.["s2"], 1);
});

test("448 M2: негативный контроль — щит опустел и не вернулся: в альбоме нет щита без наполнения", async () => {
  const shieldsModel: Record<string, { filled?: boolean }> = { s1: { filled: true }, s2: { filled: true } };
  const page = makeFakePage({ editorPicks: [], walls: 2, shieldsModel });
  await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model: { items: {} } });
  shieldsModel.s1!.filled = false;
  shieldsModel.s2!.filled = false;
  await exportEditorPdf(page, { timeoutMs: 5000 }, "1", { model: { items: {} } });
  const plansFinal = page.__printer()["plansFinal"] as { sys: string; print: boolean; id_shield?: string }[];
  assert.ok(!plansFinal.some((e) => e.sys === "shield" && e.print), "оба щита опустели — лист щита не печатается");
});

// ---------- M1: отказ при невозможности переключения остаётся информативным ----------

test("448 M1: вечный гард — отказ по общему сроку с состоянием навигации в сообщении", async () => {
  // гард не снимается: plan_change стоит постоянно (клики всегда отклоняются);
  // общий срок укорочен аргументом sheetTimeoutMs (юнит-таймеры)
  const page = makeFakePage({ walls: 2, plan: "water", busyPlanChangeMs: 5_000 });
  await assert.rejects(
    exportEditorPng(page, { sheet: "a", timeoutMs: 30_000, sheetTimeoutMs: 700 }, "1"),
    (e: McpError) => {
      assert.equal(e.code, "SITE_ERROR");
      assert.match(e.message, /не переключился на лист «a»/);
      return true;
    },
  );
  const printer = page.__printer();
  assert.equal((printer["pngCount"] as number) ?? 0, 0, "png() не запускался — лист не подтверждён");
});
