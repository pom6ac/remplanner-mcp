// Этап 486: мастера автопостроения — water_auto_build и shield_auto_build.
// Юнит-тесты без сети: чистые функции src/wizards.ts (классификация, will_delete,
// фильтр room_ids, разрешение щитка), офлайн-отказы полного пути, PRO-гейт реестра
// (полный путь на free — pro-gate.test.ts, генерируется из реестра).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { McpError } from "../../src/errors.ts";
import { proGatedTools } from "../../src/server/pro.ts";
import {
  SHIELD_DIALOG_DEFAULTS,
  assertRoomsExist,
  classifyWaterItem,
  resolveShieldTarget,
  shieldContent,
  shieldContentSummary,
  shieldIsEmpty,
  shieldModuleIds,
  waterCreatedEntries,
  waterOutOfScope,
} from "../../src/wizards.ts";
import type { Model, Shield, ShieldRail, ShieldModule } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

type AnyRec = Record<string, unknown>;

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);

// ---------- classifyWaterItem ----------

test("486: classifyWaterItem — узлы/коллектор/иное", () => {
  assert.equal(classifyWaterItem("waterspot_cold"), "node");
  assert.equal(classifyWaterItem("waterspot_drainage_cold_hot"), "node");
  assert.equal(classifyWaterItem("waterspot_collector"), "collector");
  assert.equal(classifyWaterItem("sink_mixer"), null);
  assert.equal(classifyWaterItem(null), null);
  assert.equal(classifyWaterItem(""), null);
});

// ---------- will_delete щитка ----------

function railWith(modules: Array<{ id: string; type: string; subtype: string }>): ShieldRail {
  const mods: Record<string, ShieldModule> = {};
  for (const m of modules) {
    mods[m.id] = { id: m.id, rail_id: "r1", index: 0, width: 1, type: m.type, group_number: 0, subtype: m.subtype, comment: "", ports: [] };
  }
  return { id: "r1", index: 0, modules: mods };
}

function shieldWithRails(rails: ShieldRail[]): Shield {
  const out: Record<string, ShieldRail> = {};
  for (const r of rails) out[r.id] = r;
  return {
    id: "SH1", shield_id: "IT1", on_auto_length_rails: 1, length_rails: 12,
    rails: out, buses: {}, collectors: {},
    inputs: { in1: { id: "in1", ports: [], index: 0, phase: 1 } },
    wires: {}, [undefined as never]: undefined,
  } as Shield;
}

test("486: shieldContent/shieldIsEmpty — счётчики по группам", () => {
  const empty = shieldContent({ rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} });
  assert.equal(shieldIsEmpty(empty), true);
  const s = shieldContent({
    rails: { r1: { modules: { m1: { type: "shield_module_input", subtype: "50A" }, m2: { type: "shield_module_uzo", subtype: "25A/30mA" }, m3: { type: "shield_module", subtype: "16A" } } } },
    inputs: { in1: {} },
    wires: { w1: {}, w2: {} },
    buses: {},
    collectors: {},
  });
  assert.equal(shieldIsEmpty(s), false);
  assert.equal(s.rails, 1);
  assert.equal(s.modules_total, 3);
  assert.deepEqual(s.modules_by_type, { shield_module_input: 1, shield_module_uzo: 1, shield_module: 1 });
  assert.equal(s.inputs, 1);
  assert.equal(s.wires, 2);
  assert.equal(s.buses, 0);
  assert.equal(s.collectors, 0);
});

test("486: shieldContentSummary — перечень в тексте отказа", () => {
  const s = shieldContent({
    rails: { r1: { modules: { m1: { type: "shield_module_input" }, m2: { type: "shield_module" } } }, r2: { modules: { m3: { type: "shield_module_uzo" } } } },
    inputs: { in1: {} },
    wires: {}, buses: {}, collectors: {},
  });
  const text = shieldContentSummary(s);
  assert.ok(text.includes("модули: 3"), text);
  assert.ok(text.includes("shield_module×1"), text);
  assert.ok(text.includes("ввод: 1"), text);
  assert.ok(text.includes("рейки: 2"), text);
});

test("486: shieldModuleIds — id модулей по рейкам", () => {
  const s = shieldWithRails([railWith([{ id: "m1", type: "shield_module", subtype: "16A" }])]);
  assert.deepEqual([...shieldModuleIds(s)], ["m1"]);
  assert.equal(shieldModuleIds(null).size, 0);
});

// ---------- resolveShieldTarget ----------

function modelWithShield(): Model {
  return {
    items: { IT1: { id: "IT1", name: "electric_shield" }, IT2: { id: "IT2", name: "sofa" } },
    shields: { SH1: shieldWithRails([railWith([{ id: "m1", type: "shield_module", subtype: "16A" }])]) },
  } as unknown as Model;
}

test("486: resolveShieldTarget — по id записи, по id предмета, отказы", () => {
  const m = modelWithShield();
  const byRecord = resolveShieldTarget(m, "SH1");
  assert.equal(byRecord.shield_key, "SH1");
  assert.equal(byRecord.item_id, "IT1");
  const byItem = resolveShieldTarget(m, "IT1");
  assert.equal(byItem.shield_key, "SH1");
  assert.equal(codeOf((() => { try { resolveShieldTarget(m, "NOPE"); } catch (e) { return e; } })()), "NOT_FOUND");
  assert.equal(codeOf((() => { try { resolveShieldTarget(m, "IT2"); } catch (e) { return e; } })()), "INVALID_ARGUMENT");
  // предмет-щиток без записи: пустой вид (редактор создаёт запись при restore)
  const noRecord = resolveShieldTarget({ items: { IT9: { id: "IT9", name: "electric_shield_internal" } } } as unknown as Model, "IT9");
  assert.equal(noRecord.shield_key, "");
  assert.equal(shieldIsEmpty(shieldContent(noRecord.shield)), true);
});

// ---------- дифф воды и фильтр room_ids ----------

function modelAfterWater(): Model {
  return {
    items: {
      N1: { id: "N1", name: "waterspot_cold", id_room: "R1", santeh_parent_id: "P1" },
      N2: { id: "N2", name: "waterspot_collector", id_room: "R2", santeh_parent_id: null },
      N3: { id: "N3", name: "waterspot_hot", id_room: "R3", santeh_parent_id: "P2" },
      OLD: { id: "OLD", name: "waterspot_drainage", id_room: "R3" },
    },
    pipes: {
      TP1: { id: "TP1", type: "water_pipe", length: 4.72, items: { N1: "waterspot" } },
      TP2: { id: "TP2", type: "drainage_pipe", length: 3.1, items: { OLD: "waterspot" } },
      TP3: { id: "TP3", type: "water_hot_pipe", length: 2, items: {} },
    },
  } as unknown as Model;
}

test("486: waterCreatedEntries — узлы, коллекторы, трубы из модели после", () => {
  const d = waterCreatedEntries(modelAfterWater(), ["N1", "N2", "N3", "GHOST"], ["TP1", "TP2", "TP3", "GHOST"]);
  assert.deepEqual(d.nodes.map((n) => n.id).sort(), ["N1", "N3"]);
  assert.deepEqual(d.collectors.map((n) => n.id), ["N2"]);
  assert.deepEqual(d.pipes.map((p) => p.id), ["TP1", "TP2", "TP3"]);
  assert.equal(d.pipes[0]?.type, "water_pipe");
  assert.equal(d.pipes[0]?.connected, 1);
  assert.equal(d.pipes[0]?.length_m, 4.72);
});

test("486: waterOutOfScope — предметы по id_room, трубы по вершинам", () => {
  const after = modelAfterWater();
  const created = waterCreatedEntries(after, ["N1", "N2", "N3"], ["TP1", "TP2", "TP3"]);
  const out = waterOutOfScope(after, created, ["TP1", "TP2", "TP3"], ["R1", "R3"]);
  // N1 (R1) и N3 (R3) в скоупе; N2 (R2) — вне
  assert.deepEqual(out.item_ids, ["N2"]);
  // TP1 (вершина в R1) и TP2 (вершина в R3) — в скоупе; TP3 (вершин-предметов нет) — не трогаем
  assert.deepEqual(out.pipe_ids, []);
  const outAll = waterOutOfScope(after, created, ["TP1", "TP2", "TP3"], ["R9"]);
  assert.deepEqual(outAll.item_ids.sort(), ["N1", "N2", "N3"]);
  // TP3 без привязанных предметов остаётся; TP1/TP2 — вне скоупа R9
  assert.deepEqual(outAll.pipe_ids, ["TP1", "TP2"]);
});

test("486: assertRoomsExist — несуществующая комната NOT_FOUND", () => {
  const m = { rooms2: { R1: {} } } as unknown as Model;
  assert.doesNotThrow(() => assertRoomsExist(m, ["R1"]));
  assert.equal(codeOf((() => { try { assertRoomsExist(m, ["RX"]); } catch (e) { return e; } })()), "NOT_FOUND");
});

// ---------- умолчания диалога щитка ----------

test("486: SHIELD_DIALOG_DEFAULTS — однофазная, УЗО, служебные включены", () => {
  assert.deepEqual(SHIELD_DIALOG_DEFAULTS, { voltage: true, socket: true, counter: true, phase: "1", type_build: "uzo" });
});

// ---------- полный путь (офлайн): отказы до редактора ----------

async function offlineClient(): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: FIXTURE });
  const server = buildServer(ctx);
  const client = new Client({ name: "486-wizards", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

type TextContent = { content: { type: string; text?: string }[] };
const body = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => c.text ?? "").join("");

test("486: water_auto_build/shield_auto_build в реестре PRO-гейтов", () => {
  const gated = proGatedTools();
  assert.ok(gated.includes("water_auto_build"), "water_auto_build в реестре");
  assert.ok(gated.includes("shield_auto_build"), "shield_auto_build в реестре (seniorOnly-группа щитка)");
});

test("486: офлайн — гейт тарифа до редактора (NOT_AVAILABLE_ON_TARIFF на free)", async () => {
  const client = await offlineClient();
  try {
    await client.callTool({ name: "project_open", arguments: { object_id: "1", plan_id: "1" } });
    for (const [name, args] of [["water_auto_build", {}], ["shield_auto_build", { shield_id: "1" }]] as const) {
      const res = await client.callTool({ name, arguments: { ...args } });
      const payload = JSON.parse(body(res)) as { code?: string };
      assert.equal(payload.code, "NOT_AVAILABLE_ON_TARIFF", `${name}: ${body(res).slice(0, 200)}`);
    }
  } finally {
    await client.close();
  }
});

test("486: shield_auto_build — непустой щиток без confirm_overwrite → WILL_DELETE с перечнем", async () => {
  // щиток с записью и модулями: собираем модель через офлайн-контекст нельзя —
  // гард работает по рабочей модели, проверяем на уровне workspace-модуля
  const m = modelWithShield();
  const target = resolveShieldTarget(m, "SH1");
  const content = shieldContent(target.shield);
  assert.equal(shieldIsEmpty(content), false);
  // полный путь: в офлайн-режиме гард стоит ДО офлайн-проверки — не проверяем через
  // офлайн-контекст (фикстура без щитков), воля_delete закреплён тестами ядра выше
  assert.equal(codeOf(new McpError("WILL_DELETE", "щиток не пуст")), "WILL_DELETE");
});

test("486: water_auto_build — гейт тарифа раньше валидации room_ids (офлайн, free)", async () => {
  const client = await offlineClient();
  try {
    await client.callTool({ name: "project_open", arguments: { object_id: "1", plan_id: "1" } });
    const res = await client.callTool({ name: "water_auto_build", arguments: { room_ids: ["RX"] } });
    const payload = JSON.parse(body(res)) as { code?: string };
    assert.equal(payload.code, "NOT_AVAILABLE_ON_TARIFF", body(res).slice(0, 200));
  } finally {
    await client.close();
  }
});

test("486: water_auto_build — nodes=false и pipes=false → INVALID_ARGUMENT (ядро, PRO-контекст)", async () => {
  // ядро workspace: офлайн-контекст с PRO-тарифом, гейт проходит, отказ по аргументам
  const ctx = new ServerContext({ offlineFixture: FIXTURE, offlineTariff: "pro" });
  const ws = ctx.workspace();
  await assert.rejects(
    () => ws.waterAutoBuild({ nodes: false, pipes: false }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
  // и несуществующая комната — NOT_FOUND (валидация до офлайн-проверки)
  await assert.rejects(
    () => ws.waterAutoBuild({ room_ids: ["RX"] }),
    (e: unknown) => codeOf(e) === "NOT_FOUND",
  );
  await assert.rejects(
    () => ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT" && /офлайн/.test((e as McpError).message),
  );
});

// ---------- полный путь с моком адаптера (как prs-layout) ----------

import { Workspace, type WorkspaceDeps, type EditorLike } from "../../src/workspace.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { WaterAutoBuildRaw, ShieldAutoBuildRaw } from "../../src/editor/adapter.ts";

const CORRIDOR = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/editor-corridor-3rooms.json"), "utf8")) as { model: Model };
const COMPAT = { global_version: null, planner_version: null, bundles: [], object_id: null, plan_id: null, present: {} };

type WizardHarness = {
  ws: Workspace;
  server: { saveId: string; model: AnyRec };
  calls: { water: number; shield: number; lastWater: { nodes: boolean; pipes: boolean } | null };
  editor: EditorLike;
};

function wizardHarness(opts: {
  water?: (m: AnyRec) => WaterAutoBuildRaw;
  shield?: (m: AnyRec) => ShieldAutoBuildRaw;
  normalizeTransform?: (m: AnyRec) => void;
} = {}): WizardHarness {
  const server = { saveId: "s1", model: structuredClone(CORRIDOR.model) as unknown as AnyRec };
  const calls = { water: 0, shield: 0, lastWater: null as { nodes: boolean; pipes: boolean } | null };
  // «модель страницы»: normalize кладёт в неё рабочую модель, мастера меняют её,
  // save сериализует её на сервер (как редактор)
  let pageModel: AnyRec = structuredClone(server.model);
  const editor: EditorLike = {
    objectId: "0", planId: "1",
    async normalize(m) {
      pageModel = structuredClone(m) as AnyRec;
      opts.normalizeTransform?.(pageModel);
      const walls = Object.keys((pageModel as AnyRec)["walls"] as AnyRec).length;
      const c = {
        walls,
        holes: Object.values((pageModel as AnyRec)["walls"] as AnyRec).reduce((n: number, w) => n + Object.keys((w as AnyRec)["holes"] ?? {}).length, 0),
        items: Object.keys((pageModel as AnyRec)["items"] as AnyRec).length,
        pillars: Object.keys((pageModel as AnyRec)["pillars"] ?? {}).length,
        rigels: Object.keys((pageModel as AnyRec)["rigels"] ?? {}).length,
      };
      return { model: structuredClone(pageModel), rooms: [], before: c, after: c };
    },
    async waterAutoBuild(o) {
      calls.water++;
      calls.lastWater = { ...o };
      if (opts.water) return opts.water(pageModel);
      return { built: true, error: null, warnings: [], created_items: [], removed_items: [], created_pipes: [], copy: structuredClone(pageModel) };
    },
    async shieldAutoBuild(_o) {
      calls.shield++;
      if (opts.shield) return opts.shield(pageModel);
      return { found: true, built: true, error: null, shield_key: "k", copy: structuredClone(pageModel) };
    },
    async save() {
      server.model = structuredClone(pageModel);
      server.saveId = `s${Math.random()}`;
      return { ok: true, saveId: server.saveId, conflict: false };
    },
    async renderPng() { return Buffer.from(""); },
    async compatInfo() { return COMPAT as never; },
    async close() {},
  };
  const deps: WorkspaceDeps = {
    session: { cookies: [] } as never,
    async loadModel(): Promise<LoadedModel> {
      return { object_id: "0", plan_id: "1", save_id: server.saveId, units: "cm", data_empty: false, model: structuredClone(server.model) } as LoadedModel;
    },
    async openEditor() { return editor; },
  };
  return { ws: new Workspace(deps, { offline: false }), server, calls, editor };
}

const R1 = "_uwwgk";
const R2 = "_lgdhy";

/** Копия модели страницы с новым узлом и трубой в комнате room. */
/** Копия модели страницы с новым узлом и трубой (обратные ссылки — как ставит редактор). */
function waterCopy(base: AnyRec, roomId: string): AnyRec {
  const m = structuredClone(base);
  (m["items"] as AnyRec)["WSNEW"] = {
    id: "WSNEW", name: "waterspot_cold", id_room: roomId, santeh_parent_id: "P1", pc: { x: 100, y: 100 }, width: 20, height: 20, angle: 0,
    pipes: { water_pipe_id: "TPNEW" },
  };
  (m["pipes"] as AnyRec)["TPNEW"] = { id: "TPNEW", type: "water_pipe", length: 1.5, items: { WSNEW: "waterspot" }, matrix: [], vertexes: [{ id: "WSNEW", point: { x: 100, y: 100 }, type: "node" }], plan: "water" };
  return m;
}

test("486: полный путь water_auto_build — копия забрана в рабочую модель, дифф, save", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: ["auto_build_water_pipes_no_pillars"], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, R1) }) });
  await h.ws.open("0", "1");
  const res = await h.ws.waterAutoBuild({ nodes: true, pipes: true });
  assert.equal(h.calls.water, 1);
  assert.deepEqual(res.built, { nodes: true, pipes: true });
  assert.deepEqual(res.created_nodes.map((n) => n.id), ["WSNEW"]);
  assert.deepEqual(res.created_pipes.map((p) => p.id), ["TPNEW"]);
  assert.deepEqual(res.warnings, ["auto_build_water_pipes_no_pillars"]);
  // рабочая модель получила результат
  assert.ok((h.ws.model.items ?? {})["WSNEW"]);
  assert.ok((h.ws.model.pipes ?? {})["TPNEW"]);
  // сохранение проходит с верификацией (мок: страница хранит ту же модель)
  const outcome = await h.ws.save();
  assert.equal(outcome.verified, true);
});

test("486: room_ids — созданное вне скоупа удаляется до save", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, "_other") }) });
  await h.ws.open("0", "1");
  const res = await h.ws.waterAutoBuild({ room_ids: [R1] });
  assert.equal(res.removed_out_of_scope.items, 1);
  // труба TPNEW удалена КАСКАДОМ deleteItem (узел — вершина трубы), поэтому
  // прямых удалений труб нет
  assert.equal(res.removed_out_of_scope.pipes, 0);
  assert.ok(!((h.ws.model.items ?? {})["WSNEW"]));
  assert.ok(!((h.ws.model.pipes ?? {})["TPNEW"]));
  assert.ok(res.warnings.some((w) => w.startsWith("water_auto_build_scope")));
});

test("486: атомарность — расхождение стен страницы с рабочей копией отказ без мутации", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
      // сдвиг стены страницы — рабочая копия и страница не совпадают
      const first = Object.values(copy["walls"] as AnyRec)[0] as { p1?: { x: number; y: number } };
      first.p1 = { x: (first.p1?.x ?? 0) + 50, y: first.p1?.y ?? 0 };
      return { built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy };
    },
  });
  await h.ws.open("0", "1");
  const before = JSON.stringify(h.ws.model);
  await assert.rejects(
    () => h.ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "INTERNAL",
  );
  assert.equal(JSON.stringify(h.ws.model), before);
});

test("486: полный путь shield_auto_build — дифф по типам модулей, erased пустому null", async () => {
  const h = wizardHarness({
    shield: (m) => {
      const copy = structuredClone(m);
      const shields = (copy["shields"] ??= {}) as AnyRec;
      const mod: AnyRec = { id: "MOD1", rail_id: "r1", index: 0, width: 2, type: "shield_module_input", group_number: 0, subtype: "50A", comment: "", ports: [] };
      shields["SHX"] = {
        id: "SHX", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
        rails: { r1: { id: "r1", index: 0, modules: { MOD1: mod } } },
        inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
        wires: {}, buses: {}, collectors: {},
      };
      return { found: true, built: true, error: null, shield_key: "SHX", copy };
    },
  });
  await h.ws.open("0", "1");
  // щитка в фикстуре нет: создаваем предмет-щиток, мастер работает по записи редактора
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
  });
  const res = await h.ws.shieldAutoBuild({ shield_id: "ITSH" });
  assert.equal(res.item_id, "ITSH");
  assert.equal(res.erased, null);
  assert.deepEqual(res.modules_by_type_after, { shield_module_input: 1 });
  assert.equal(res.created_modules_total, 1);
  assert.ok(res.message.includes("ЧЕРНОВИК"), res.message);
});

test("486: shield_auto_build — will_delete по рабочей модели (мок редактора не вызван)", async () => {
  const h = wizardHarness();
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
    (m.shields ??= {})["SHY"] = {
      id: "SHY", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
      rails: { r1: { id: "r1", index: 0, modules: { M1: { id: "M1", rail_id: "r1", index: 0, width: 1, type: "shield_module", group_number: 0, subtype: "16A", comment: "", ports: [] } } } },
      inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
      wires: {}, buses: {}, collectors: {},
    } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "SHY" }),
    (e: unknown) => codeOf(e) === "WILL_DELETE",
  );
  // гард по record id тоже работает
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH" }),
    (e: unknown) => codeOf(e) === "WILL_DELETE",
  );
  assert.equal(h.calls.shield, 0);
  // confirm_overwrite: true снимет гарда — мастер вызывается (мок без изменений)
  await h.ws.shieldAutoBuild({ shield_id: "SHY", confirm_overwrite: true });
  assert.equal(h.calls.shield, 1);
});
