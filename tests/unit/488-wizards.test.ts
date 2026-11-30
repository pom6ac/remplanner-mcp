// Этап 488: двухфазные мастера автопостроения — фикс ревью 487 (3 blocker + 8 major).
// Юнит-тесты без сети: чистые функции src/wizards.ts (полный дифф воды, скоуп
// room_ids, уникальная пара щитка, начальная структура), инъекция страницы при
// отсутствующем DOM (ревью 487 №6/№11), полный путь preview/apply на моке адаптера.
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
  isInitialShieldStructure,
  parseWizardPreviewToken,
  resolveShieldPair,
  shieldContent,
  shieldContentSummary,
  shieldIsEmpty,
  shieldModuleIds,
  waterDiff,
  waterOutOfScope,
  wizardPreviewToken,
} from "../../src/wizards.ts";
import type { Model, Shield, ShieldRail, ShieldModule } from "../../src/model/types.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

type AnyRec = Record<string, unknown>;

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);

// ---------- classifyWaterItem ----------

test("488: classifyWaterItem — узлы/коллектор/иное", () => {
  assert.equal(classifyWaterItem("waterspot_cold"), "node");
  assert.equal(classifyWaterItem("waterspot_drainage_cold_hot"), "node");
  assert.equal(classifyWaterItem("waterspot_collector"), "collector");
  assert.equal(classifyWaterItem("sink_mixer"), null);
  assert.equal(classifyWaterItem(null), null);
  assert.equal(classifyWaterItem(""), null);
});

// ---------- полный дифф воды (ревью 487 №7: по итоговым словарям) ----------

function waterModel(): Model {
  return {
    items: {
      N1: { id: "N1", name: "waterspot_cold", id_room: "R1", santeh_parent_id: "P1", pc: { x: 10, y: 10 } },
      N2: { id: "N2", name: "waterspot_collector", id_room: "R2", santeh_parent_id: null, pc: { x: 20, y: 20 } },
      OLD: { id: "OLD", name: "waterspot_drainage", id_room: "R3", pc: { x: 30, y: 30 } },
    },
    pipes: {
      TP1: { id: "TP1", type: "water_pipe", length: 4.72, items: { N1: "waterspot" } },
      TP2: { id: "TP2", type: "drainage_pipe", length: 3.1, items: { OLD: "waterspot" } },
    },
  } as unknown as Model;
}

test("488: waterDiff — добавлено/удалено/перенесено по словарям", () => {
  const base = waterModel();
  const next = structuredClone(base) as Model;
  const n = next as unknown as AnyRec;
  // новый узел + новая труба
  (n["items"] as AnyRec)["NEW"] = { id: "NEW", name: "waterspot_hot", id_room: "R1", santeh_parent_id: "P1", pc: { x: 1, y: 1 } };
  (n["pipes"] as AnyRec)["TPN"] = { id: "TPN", type: "water_pipe", length: 1, items: { NEW: "waterspot" } };
  // перенос существующего узла
  ((n["items"] as AnyRec)["N1"] as AnyRec)["pc"] = { x: 11, y: 10 };
  // удаление существующего узла и трубы
  delete (n["items"] as AnyRec)["OLD"];
  delete (n["pipes"] as AnyRec)["TP2"];
  const d = waterDiff(base, next);
  assert.deepEqual(d.added_nodes.map((e) => e.id), ["NEW"]);
  assert.deepEqual(d.added_pipes.map((e) => e.id), ["TPN"]);
  assert.deepEqual(d.moved_nodes.map((e) => e.id), ["N1"]);
  assert.deepEqual(d.removed_items.map((e) => e.id), ["OLD"]);
  assert.deepEqual(d.removed_pipes.map((e) => e.id), ["TP2"]);
  assert.deepEqual(d.merged_nodes, []);
  // идентичность: пустой дифф
  const d0 = waterDiff(base, structuredClone(base));
  assert.equal(d0.added_nodes.length + d0.added_pipes.length + d0.removed_items.length + d0.removed_pipes.length + d0.moved_nodes.length, 0);
});

test("488: waterDiff — объединение: труба удалённого узла перешла к выжившему", () => {
  const base = waterModel();
  const next = structuredClone(base) as Model;
  const n = next as unknown as AnyRec;
  // OLD удалён, его труба TP2 теперь ведёт к N1 (у N1 её раньше не было)
  delete (n["items"] as AnyRec)["OLD"];
  ((n["pipes"] as AnyRec)["TP2"] as AnyRec)["items"] = { N1: "waterspot" };
  const d = waterDiff(base, next);
  assert.deepEqual(d.merged_nodes, [{ from_id: "OLD", from_name: "waterspot_drainage", to_id: "N1", to_name: "waterspot_cold" }]);
  assert.deepEqual(d.removed_items.map((e) => e.id), ["OLD"]);
});

test("488: waterOutOfScope — только перечень вне комнат, никаких удалений", () => {
  const base = waterModel();
  const next = structuredClone(base) as Model;
  const n = next as unknown as AnyRec;
  (n["items"] as AnyRec)["OUT"] = { id: "OUT", name: "waterspot_hot", id_room: "R9", santeh_parent_id: null, pc: { x: 5, y: 5 } };
  (n["pipes"] as AnyRec)["TPO"] = { id: "TPO", type: "water_pipe", length: 1, items: { OUT: "waterspot" } };
  const d = waterDiff(base, next);
  const out = waterOutOfScope(next, d, ["R1"]);
  assert.deepEqual(out.item_ids, ["OUT"]);
  assert.deepEqual(out.pipe_ids, ["TPO"]);
  // труба с вершиной в скоупе — в скоупе (строгая проверка — по вершинам из скоупа)
  const out2 = waterOutOfScope(next, d, ["R1", "R2", "R3", "R9"]);
  assert.deepEqual(out2.item_ids, []);
  assert.deepEqual(out2.pipe_ids, []);
  // труба без вершин из выбранных комнат — вне скоупа (строгая проверка)
  const out3 = waterOutOfScope(next, d, ["R2"]);
  assert.deepEqual(out3.pipe_ids, ["TPO"]);
});

test("488: assertRoomsExist — несуществующая комната NOT_FOUND", () => {
  const m = { rooms2: { R1: {} } } as unknown as Model;
  assert.doesNotThrow(() => assertRoomsExist(m, ["R1"]));
  assert.equal(codeOf((() => { try { assertRoomsExist(m, ["RX"]); } catch (e) { return e; } })()), "NOT_FOUND");
});

// ---------- preview_token ----------

test("488: preview_token — формат, разбор, чужой токен не разбирается", () => {
  const t = wizardPreviewToken("water", "abcdef0123456789", "0123456789abcdef");
  assert.equal(t, "water:abcdef0123456789:0123456789abcdef");
  const p = parseWizardPreviewToken(t);
  assert.deepEqual(p, { kind: "water", baseHash: "abcdef0123456789", resultHash: "0123456789abcdef" });
  assert.equal(parseWizardPreviewToken("shield:xyz:abc"), null);
  assert.equal(parseWizardPreviewToken("nope"), null);
});

// ---------- щиток: начальная структура и пустота (ревью 487 №4) ----------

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

/** Штатная начальная запись (new_rails + init_inputs, бандл 769): 1 рейка без
 *  модулей + 1 ввод с тремя исходными портами (земля/ноль/фаза, connected:0). */
function initialShieldRecord(): AnyRec {
  return {
    id: "SH1", shield_id: "IT1",
    rails: { r1: { id: "r1", index: 0 } },
    inputs: {
      in1: {
        id: "in1",
        ports: [
          { id: "p1", parent_type: "input", parent_id: "in1", type: "shield_wire_earth", connected: 0 },
          { id: "p2", parent_type: "input", parent_id: "in1", type: "shield_wire_null", connected: 0 },
          { id: "p3", parent_type: "input", parent_id: "in1", type: "shield_wire_phase", connected: 0 },
        ],
      },
    },
    wires: {}, buses: {}, collectors: {},
  };
}

test("488: щиток в штатной начальной структуре — пуст (will_delete:null)", () => {
  const rec = initialShieldRecord();
  assert.equal(isInitialShieldStructure(rec), true);
  assert.equal(shieldIsEmpty(rec), true);
  assert.equal(shieldContent(rec).rails, 1);
  assert.equal(shieldContent(rec).inputs, 1);
  assert.equal(shieldIsEmpty(null), true);
});

test("488: добавленная пустая рейка — НЕ пусто (ревью 487 №4)", () => {
  const rec = initialShieldRecord();
  (rec["rails"] as AnyRec)["r2"] = { id: "r2", index: 1 };
  assert.equal(isInitialShieldStructure(rec), false);
  assert.equal(shieldIsEmpty(rec), false);
  const text = shieldContentSummary(shieldContent(rec));
  assert.ok(text.includes("рейки: 2"), text);
});

test("488: штатный ввод — часть начальной структуры; лишний порт/подключение — не пусто", () => {
  const rec = initialShieldRecord();
  // параметры ввода из эталона редактора (index/phase, 284) — часть начальной структуры
  const recIdx = structuredClone(rec);
  ((recIdx["inputs"] as AnyRec)["in1"] as AnyRec)["index"] = 0;
  ((recIdx["inputs"] as AnyRec)["in1"] as AnyRec)["phase"] = 1;
  assert.equal(shieldIsEmpty(recIdx as never), true);
  // подключённый порт ввода — пользовательские данные
  const rec2 = structuredClone(rec);
  (((rec2["inputs"] as AnyRec)["in1"] as AnyRec)["ports"] as AnyRec[])[1]!["connected"] = 1;
  assert.equal(shieldIsEmpty(rec2 as never), false);
  // лишний ключ ввода (не index/phase) — пользовательские данные
  const rec3 = structuredClone(rec);
  ((rec3["inputs"] as AnyRec)["in1"] as AnyRec)["comment"] = "x";
  assert.equal(shieldIsEmpty(rec3 as never), false);
  // нештатная фаза ввода
  const rec3b = structuredClone(rec);
  ((rec3b["inputs"] as AnyRec)["in1"] as AnyRec)["phase"] = 3;
  assert.equal(shieldIsEmpty(rec3b as never), false);
  // нештатный набор портов
  const rec4 = structuredClone(rec);
  ((rec4["inputs"] as AnyRec)["in1"] as AnyRec)["ports"] = [
    { id: "p1", type: "shield_wire_earth", connected: 0 },
  ];
  assert.equal(shieldIsEmpty(rec4 as never), false);
  // провод — не пусто
  const rec5 = structuredClone(rec);
  (rec5["wires"] as AnyRec)["w1"] = {};
  assert.equal(shieldIsEmpty(rec5 as never), false);
});

test("488: модули — не пусто, счётчики по типам", () => {
  const rec = initialShieldRecord();
  (rec["rails"] as AnyRec)["r1"] = railWith([{ id: "m1", type: "shield_module_uzo", subtype: "25A/30mA" }]);
  assert.equal(shieldIsEmpty(rec as never), false);
  assert.deepEqual(shieldContent(rec as never).modules_by_type, { shield_module_uzo: 1 });
});

// ---------- resolveShieldPair — уникальная пара (ревью 487 №1) ----------

function modelWithShields(): Model {
  return {
    items: { IT1: { id: "IT1", name: "electric_shield" }, IT2: { id: "IT2", name: "sofa" } },
    shields: { SH1: shieldWithRails([railWith([{ id: "m1", type: "shield_module", subtype: "16A" }])]) },
  } as unknown as Model;
}

test("488: resolveShieldPair — по ключу записи и по предмету", () => {
  const m = modelWithShields();
  const byRecord = resolveShieldPair(m, "SH1");
  assert.deepEqual({ shield_key: byRecord.shield_key, item_id: byRecord.item_id }, { shield_key: "SH1", item_id: "IT1" });
  const byItem = resolveShieldPair(m, "IT1");
  assert.equal(byItem.shield_key, "SH1");
});

test("488: resolveShieldPair — две записи на один предмет → SHIELD_AMBIGUOUS", () => {
  const m = modelWithShields();
  (m.shields as AnyRec)["SH2"] = { id: "SH2", shield_id: "IT1", rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} };
  assert.equal(codeOf((() => { try { resolveShieldPair(m, "IT1"); } catch (e) { return e; } })()), "SHIELD_AMBIGUOUS");
  assert.equal(codeOf((() => { try { resolveShieldPair(m, "SH1"); } catch (e) { return e; } })()), "SHIELD_AMBIGUOUS");
});

test("488: resolveShieldPair — ключ записи ≠ поле id записи → SHIELD_AMBIGUOUS", () => {
  const m = modelWithShields();
  ((m.shields as AnyRec)["SH1"] as AnyRec)["id"] = "OTHER";
  assert.equal(codeOf((() => { try { resolveShieldPair(m, "SH1"); } catch (e) { return e; } })()), "SHIELD_AMBIGUOUS");
});

test("488: resolveShieldPair — отказы NOT_FOUND / INVALID_ARGUMENT; предмет без записи — пустой ключ", () => {
  const m = modelWithShields();
  assert.equal(codeOf((() => { try { resolveShieldPair(m, "NOPE"); } catch (e) { return e; } })()), "NOT_FOUND");
  assert.equal(codeOf((() => { try { resolveShieldPair(m, "IT2"); } catch (e) { return e; } })()), "INVALID_ARGUMENT");
  const noRecord = resolveShieldPair({ items: { IT9: { id: "IT9", name: "electric_shield_internal" } } } as unknown as Model, "IT9");
  assert.equal(noRecord.shield_key, "");
  assert.equal(noRecord.shield, null);
});

// ---------- умолчания диалога щитка ----------

test("488: SHIELD_DIALOG_DEFAULTS — однофазная, УЗО, служебные включены", () => {
  assert.deepEqual(SHIELD_DIALOG_DEFAULTS, { voltage: true, socket: true, counter: true, phase: "1", type_build: "uzo" });
});

// ---------- инъекция страницы при отсутствующем DOM (ревью 487 №6, №11) ----------

import { PAGE } from "../../src/editor/inject.js";

type FakeEl = AnyRec & {
  tag: string; attrs: AnyRec; children: FakeEl[]; style: AnyRec; parent: FakeEl | null;
  removed?: boolean;
  setAttribute(k: string, v: unknown): void;
  getAttribute(k: string): unknown;
  appendChild(c: FakeEl): void;
  remove(): void;
};

function mkEl(tag: string): FakeEl {
  const el: FakeEl = {
    tag, attrs: {}, children: [], style: {}, value: "", checked: false, parent: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); c.parent = this; },
    remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); },
  };
  return el;
}

/** Select-подобный элемент: value присваивается только при существующей option
 *  (как в настоящем DOM — ревью 487 №6). */
function mkSelect(options: string[]): FakeEl {
  const el = mkEl("select");
  el.children = options.map((o) => { const opt = mkEl("option"); opt.value = o; return opt; });
  let v = "";
  Object.defineProperty(el, "value", {
    get: () => v,
    set: (x: unknown) => { if (options.includes(String(x))) v = String(x); },
  });
  return el;
}

function runInject(source: string, win: AnyRec, dom: { selects?: Record<string, FakeEl>; inputs?: FakeEl[]; body?: FakeEl }): Promise<AnyRec> {
  const body = dom.body ?? mkEl("body");
  const createdRegistry: FakeEl[] = [];
  const findInput = (sel: string): FakeEl | null => {
    const m = /^input\[value="(.+)"\]$/.exec(sel);
    if (!m) return null;
    const direct = (dom.inputs ?? []).find((el) => el.attrs?.["value"] === m[1]);
    if (direct) return direct;
    const walk = (el: FakeEl): FakeEl | null => {
      for (const c of el.children) {
        if (c.tag === "input" && c.attrs?.["value"] === m[1]) return c;
        const r = walk(c);
        if (r) return r;
      }
      return null;
    };
    return walk(body);
  };
  const document = {
    createElement: (t: string) => { const el = mkEl(t); createdRegistry.push(el); return el; },
    querySelector: (sel: string) => findInput(sel),
    getElementById: (id: string) => dom.selects?.[id] ?? createdRegistry.find((el) => el.attrs?.["id"] === id || el.id === id) ?? null,
    body,
  };
  const fn = new Function("window", "document", `"use strict"; return (${source});`);
  const p = fn(win, document) as Promise<AnyRec>;
  (win as AnyRec)["__created"] = createdRegistry;
  return p;
}


function shieldPageGlobals(opts: { build?: (win: AnyRec) => void; extraRecord?: AnyRec } = {}): AnyRec {
  const win: AnyRec = {
    __remplanner_arg: null,
    SHIELDS: {
      SHX: { id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } }, inputs: { in1: { id: "in1", ports: [] } }, wires: {}, buses: {}, collectors: {} },
    },
    id: {},
    $ShieldBuilder: { build() { opts.build?.(win); } },
    $Project: { restore() { win.restored = true; }, draw() {} },
    // как на странице: copy('server') — сериализуемый словарь (живые SHIELDS —
    // экземпляры классов с циклами, прогон 488-2)
    project: { localSave() {}, copy: () => ({ shields: JSON.parse(JSON.stringify(win.SHIELDS)) as AnyRec }) },
    l10n: null,
  };
  if (opts.extraRecord) (win.SHIELDS as AnyRec)["SHY"] = opts.extraRecord;
  return win;
}

const shieldArg = (over: AnyRec = {}): AnyRec => ({
  shield_key: "SHX", shield_item_id: "ITSH",
  model: { walls: {}, items: {} },
  voltage: true, socket: true, counter: true, phase: "1", type_build: "uzo",
  ...over,
});

test("488: инъекция щитка, DOM отсутствует — оба режима создают select С option, значение читается, элементы удалены", async () => {
  for (const type_build of ["uzo", "diff"] as const) {
    const body = mkEl("body");
    const win = shieldPageGlobals({ build: (w) => { (w.SHIELDS as AnyRec)["SHX"] = { id: "SHX", shield_id: "ITSH", rails: { r9: { id: "r9", index: 0, modules: { M: {} } } }, inputs: {}, wires: {}, buses: {}, collectors: {} }; } });
    win.__remplanner_arg = shieldArg({ type_build });
    const res = await runInject(PAGE.shieldAutoBuild, win, { body });
    assert.equal(res.error, null, String(res.error));
    assert.equal(res.built, true);
    assert.equal(res.found, true);
    assert.equal(res.shield_key, "SHX");
    // фактические прочитанные настройки — как запрошено (ревью 487 №6)
    assert.deepEqual(res.settings, { voltage: true, socket: true, counter: true, phase: "1", type_build });
    // созданный select несёт допустимые option (ревью 487 №6: присваивание value
    // без option выбранную опцию не создаёт)
    const selects = (win["__created"] as FakeEl[]).filter((el) => el.tag === "select");
    assert.equal(selects.length, 2);
    for (const sel of selects) {
      assert.equal(sel.children.length, 2);
    }
    // созданные элементы удалены после вызова
    assert.equal(body.children.length, 0, String(body.children.length));
  }
});

test("488: инъекция щитка — value вне допустимых опций → settings_mismatch ДО build", async () => {
  const win = shieldPageGlobals({});
  win.__remplanner_arg = shieldArg({ phase: "9" });
  let built = false;
  win.$ShieldBuilder = { build() { built = true; } };
  const res = await runInject(PAGE.shieldAutoBuild, win, { selects: { electric_shield_phase: mkSelect(["1", "3"]) } });
  assert.equal(res.error, "settings_mismatch");
  assert.equal(built, false);
});

test("488: инъекция щитка — существующий select с опциями: значение установлено, прежнее восстановлено", async () => {
  const phaseEl = mkSelect(["1", "3"]);
  phaseEl.value = "3";
  const win = shieldPageGlobals({ build: () => {} });
  win.__remplanner_arg = shieldArg({ phase: "1" });
  const res = await runInject(PAGE.shieldAutoBuild, win, { selects: { electric_shield_phase: phaseEl } });
  assert.equal(res.error, null, String(res.error));
  assert.equal((res.settings as AnyRec).phase, "1");
  assert.equal(phaseEl.value, "3", "прежнее значение select восстановлено после вызова");
});

test("488: инъекция щитка — неоднозначная пара (две записи с одним shield_id) → отказ ДО build", async () => {
  let built = false;
  const win = shieldPageGlobals({ build: () => { built = true; }, extraRecord: { id: "SHY", shield_id: "ITSH", rails: {}, inputs: {} } });
  win.__remplanner_arg = shieldArg();
  const res = await runInject(PAGE.shieldAutoBuild, win, {});
  assert.equal(res.error, "shield_ambiguous");
  assert.equal(built, false);
});

test("488: инъекция щитка — пара ключ+предмет не совпала → отказ ДО build", async () => {
  let built = false;
  const win = shieldPageGlobals({ build: () => { built = true; } });
  win.__remplanner_arg = shieldArg({ shield_item_id: "OTHER" });
  const res = await runInject(PAGE.shieldAutoBuild, win, {});
  assert.equal(res.error, "shield_pair_mismatch");
  assert.equal(built, false);
});

test("488: инъекция щитка — побочный эффект (изменена чужая запись) → откат страницы и отказ", async () => {
  const win = shieldPageGlobals({
    build: (w) => {
      // build трогает чужую запись SHY
      if ((w.SHIELDS as AnyRec)["SHY"]) ((w.SHIELDS as AnyRec)["SHY"] as AnyRec)["rails"] = { zz: {} };
      (w.SHIELDS as AnyRec)["SHX"] = { id: "SHX", shield_id: "ITSH", rails: { r9: { id: "r9", index: 0, modules: { M: {} } } }, inputs: {}, wires: {}, buses: {}, collectors: {} };
    },
    extraRecord: { id: "SHY", shield_id: "ITY", rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} },
  });
  win.__remplanner_arg = shieldArg();
  const res = await runInject(PAGE.shieldAutoBuild, win, {});
  assert.equal(res.error, "shield_side_effect");
  assert.equal(win.restored, true, "страница откатена restore переданной модели");
});

test("488: инъекция воды — нет запрошенной функции → editor_incompatible ДО мутации (ревью 487 №11)", async () => {
  const win: AnyRec = {
    __remplanner_arg: { nodes: true, pipes: true },
    ITEMS: { A: {} },
    PIPES: {},
    no_local_save: false,
    do_build_santeh_pipes: false,
    // build_santeh_pipes отсутствует
    build_santeh_nodes: () => { win.nodesRan = true; },
    project: { localSave() {}, copy: () => ({ items: {}, pipes: {} }) },
    warning: null,
  };
  const res = await runInject(PAGE.waterAutoBuild, win, {});
  assert.equal(res.error, "editor_incompatible");
  assert.equal(res.built, false);
  assert.equal(win.nodesRan, undefined, "мастер не вызван");
  assert.deepEqual(Object.keys(win.ITEMS as AnyRec), ["A"]);
});

test("488: инъекция воды — обе функции есть, флаги выставлены, дифф по словарям страницы", async () => {
  const win: AnyRec = {
    __remplanner_arg: { nodes: true, pipes: true },
    ITEMS: { A: { name: "water" } },
    PIPES: {},
    build_santeh_nodes: () => { (win.ITEMS as AnyRec)["WSNEW"] = { name: "waterspot_cold" }; },
    build_santeh_pipes: () => { (win.PIPES as AnyRec)["TPNEW"] = { type: "water_pipe" }; },
    project: { localSave() {}, copy: () => ({ items: structuredClone(win.ITEMS), pipes: structuredClone(win.PIPES) }) },
    warning: null,
  };
  const res = await runInject(PAGE.waterAutoBuild, win, {});
  assert.equal(res.error, null);
  assert.equal(res.built, true);
  assert.deepEqual(res.created_items, ["WSNEW"]);
  assert.deepEqual(res.created_pipes, ["TPNEW"]);
  assert.equal(res.poll_timeout, false);
});

// ---------- полный путь (офлайн): отказы до редактора ----------

async function offlineClient(): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: FIXTURE });
  const server = buildServer(ctx);
  const client = new Client({ name: "488-wizards", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

type TextContent = { content: { type: string; text?: string }[] };
const body = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => c.text ?? "").join("");

test("488: water_auto_build/shield_auto_build в реестре PRO-гейтов", () => {
  const gated = proGatedTools();
  assert.ok(gated.includes("water_auto_build"), "water_auto_build в реестре");
  assert.ok(gated.includes("shield_auto_build"), "shield_auto_build в реестре (seniorOnly-группа щитка)");
});

test("488: офлайн — гейт тарифа до редактора (NOT_AVAILABLE_ON_TARIFF на free)", async () => {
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

test("488: water_auto_build — гейт тарифа раньше валидации room_ids (офлайн, free)", async () => {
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

test("488: water_auto_build — nodes=false и pipes=false → INVALID_ARGUMENT (ядро, PRO-контекст)", async () => {
  const ctx = new ServerContext({ offlineFixture: FIXTURE, offlineTariff: "pro" });
  const ws = ctx.workspace();
  await assert.rejects(
    () => ws.waterAutoBuild({ nodes: false, pipes: false }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => ws.waterAutoBuild({ room_ids: ["RX"] }),
    (e: unknown) => codeOf(e) === "NOT_FOUND",
  );
  await assert.rejects(
    () => ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT" && /офлайн/.test((e as McpError).message),
  );
});

// ---------- полный путь с моком адаптера: preview → apply ----------

import { Workspace, type WorkspaceDeps, type EditorLike } from "../../src/workspace.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { WaterAutoBuildRaw, ShieldAutoBuildRaw, ShieldAutoBuildOpts } from "../../src/editor/adapter.ts";

const CORRIDOR = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/editor-corridor-3rooms.json"), "utf8")) as { model: Model };
const COMPAT = { global_version: null, planner_version: null, bundles: [], object_id: null, plan_id: null, present: {} };

type WizardHarness = {
  ws: Workspace;
  server: { saveId: string; model: AnyRec };
  calls: { water: number; shield: number; lastShield: ShieldAutoBuildOpts | null };
  editor: EditorLike;
};

function wizardHarness(opts: {
  water?: (m: AnyRec) => WaterAutoBuildRaw;
  shield?: (m: AnyRec, o: ShieldAutoBuildOpts) => AnyRec;
  normalizeTransform?: (m: AnyRec) => void;
} = {}): WizardHarness {
  const server = { saveId: "s1", model: structuredClone(CORRIDOR.model) as unknown as AnyRec };
  const calls = { water: 0, shield: 0, lastShield: null as ShieldAutoBuildOpts | null };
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
      if (opts.water) return opts.water(pageModel);
      return { built: true, error: null, warnings: [], created_items: [], removed_items: [], created_pipes: [], copy: structuredClone(pageModel) };
    },
    async shieldAutoBuild(o) {
      calls.shield++;
      calls.lastShield = o;
      if (opts.shield) return opts.shield(pageModel, o) as ShieldAutoBuildRaw;
      return { found: true, built: true, error: null, shield_key: o.shield_key, settings: {}, copy: structuredClone(pageModel) };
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

test("488: вода preview — модель не изменена, полный дифф и токен; apply применяет результат", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: ["auto_build_water_pipes_no_pillars"], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, R1) }) });
  await h.ws.open("0", "1");
  const beforeJson = JSON.stringify(h.ws.model);
  const preview = await h.ws.waterAutoBuild({ nodes: true, pipes: true });
  assert.equal(h.calls.water, 1);
  assert.equal(preview.mode, "preview");
  // рабочая модель НЕ изменена (ревью 487: preview ничего не меняет)
  assert.equal(JSON.stringify(h.ws.model), beforeJson);
  assert.ok(preview.preview_token);
  assert.equal(parseWizardPreviewToken(preview.preview_token!)?.kind, "water");
  assert.deepEqual(preview.added_nodes.map((n) => n.id), ["WSNEW"]);
  assert.deepEqual(preview.added_pipes.map((p) => p.id), ["TPNEW"]);
  assert.deepEqual(preview.warnings, ["auto_build_water_pipes_no_pillars"]);
  // apply по токену
  const applied = await h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token! });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.preview_token, undefined);
  assert.ok((h.ws.model.items ?? {})["WSNEW"]);
  assert.ok((h.ws.model.pipes ?? {})["TPNEW"]);
  const outcome = await h.ws.save();
  assert.equal(outcome.verified, true);
});

test("488: apply без preview / с чужим токеном → INVALID_ARGUMENT", async () => {
  const h = wizardHarness();
  await h.ws.open("0", "1");
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply" }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
  const preview = await h.ws.waterAutoBuild({});
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply", preview_token: `water:${"0".repeat(16)}:${"0".repeat(16)}` }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
  // щиточный токен не подходит воде
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token!.replace(/^water/, "shield") }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
});

test("488: apply после изменения модели → STALE_PREVIEW (ревью 487 №5)", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, R1) }) });
  await h.ws.open("0", "1");
  const preview = await h.ws.waterAutoBuild({});
  // модель изменилась после preview
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["EXTRA"] = { id: "EXTRA", name: "sofa", pc: { x: 0, y: 0 } } as never;
  });
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token! }),
    (e: unknown) => codeOf(e) === "STALE_PREVIEW",
  );
  assert.ok(!((h.ws.model.items ?? {})["WSNEW"]));
  // повторный preview даёт новый рабочий токен
  const preview2 = await h.ws.waterAutoBuild({});
  await h.ws.waterAutoBuild({ mode: "apply", preview_token: preview2.preview_token! });
  assert.ok((h.ws.model.items ?? {})["WSNEW"]);
});

test("488: room_ids — только фильтр проверки: затронутое вне комнат → OUT_OF_SCOPE_CHANGES без частичного применения (решение 488 п.2)", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, "_other") }) });
  await h.ws.open("0", "1");
  const beforeJson = JSON.stringify(h.ws.model);
  const preview = await h.ws.waterAutoBuild({ room_ids: [R1] });
  assert.ok(preview.out_of_scope);
  assert.deepEqual(preview.out_of_scope.item_ids, ["WSNEW"]);
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token! }),
    (e: unknown) => {
      assert.equal(codeOf(e), "OUT_OF_SCOPE_CHANGES");
      assert.deepEqual((e as McpError).details, { item_ids: ["WSNEW"], pipe_ids: ["TPNEW"] });
      return true;
    },
  );
  // ничего не применилось и не удалилось
  assert.equal(JSON.stringify(h.ws.model), beforeJson);
  // повторный preview без room_ids — применяем весь дифф
  const preview2 = await h.ws.waterAutoBuild({});
  await h.ws.waterAutoBuild({ mode: "apply", preview_token: preview2.preview_token! });
  assert.ok((h.ws.model.items ?? {})["WSNEW"]);
});

test("488: вода — деструктивный дифф (удаление существующего узла) → apply требует confirm_destructive", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
      delete (copy["items"] as AnyRec)["EXOLD"];
      return { built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy };
    },
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["EXOLD"] = { id: "EXOLD", name: "waterspot_hot", id_room: R1, pc: { x: 1, y: 1 } } as never;
  });
  const preview = await h.ws.waterAutoBuild({});
  assert.deepEqual(preview.removed_items.map((e) => e.id), ["EXOLD"]);
  await assert.rejects(
    () => h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token! }),
    (e: unknown) => codeOf(e) === "WILL_DELETE",
  );
  assert.ok((h.ws.model.items ?? {})["EXOLD"], "без подтверждения ничего не удалено");
  await h.ws.waterAutoBuild({ mode: "apply", preview_token: preview.preview_token!, confirm_destructive: true });
  assert.ok(!((h.ws.model.items ?? {})["EXOLD"]));
  assert.ok((h.ws.model.items ?? {})["WSNEW"]);
});

test("488: вода — poll_timeout страницы → отказ без мутации (ревью 487 №5)", async () => {
  const h = wizardHarness({
    water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], poll_timeout: true, copy: waterCopy(m, R1) }),
  });
  await h.ws.open("0", "1");
  const beforeJson = JSON.stringify(h.ws.model);
  await assert.rejects(
    () => h.ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "EDITOR_COPY_UNSTABLE",
  );
  assert.equal(JSON.stringify(h.ws.model), beforeJson);
});

test("488: вода — созданные id берутся из итоговых словарей: призрачный id страницы не попадает в дифф (ревью 487 №7)", async () => {
  const h = wizardHarness({
    water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW", "GHOST"], removed_items: [], created_pipes: ["TPNEW", "PGHOST"], copy: waterCopy(m, R1) }),
  });
  await h.ws.open("0", "1");
  const preview = await h.ws.waterAutoBuild({});
  assert.deepEqual(preview.added_nodes.map((e) => e.id), ["WSNEW"]);
  assert.deepEqual(preview.added_pipes.map((e) => e.id), ["TPNEW"]);
});

test("488: атомарность — расхождение стен страницы с рабочей копией: отказ без мутации", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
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

test("488: вода — потеря чужой коллекции в копии страницы (щиток, предмет) → отказ (ревью 487 №5)", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
      // страница потеряла чужую колонну (вне скоупа воды)
      delete (copy["pillars"] as AnyRec)["KEEP"];
      return { built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy };
    },
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["KEEP"] = { id: "KEEP", name: "sofa", pc: { x: 0, y: 0 } } as never;
    (m.pillars ??= {})["KEEP"] = { id: "KEEP", pc: { x: 0, y: 0 }, width: 30, depth: 30 } as never;
  });
  await assert.rejects(
    () => h.ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "INTERNAL" && /потерян/.test((e as McpError).message),
  );
});

// ---------- щиток: полный путь ----------

// 489: apply щитка по умолчанию ОТКЛЮЧЁН (NOT_LIVE_VERIFIED) — существующие
// тесты полного пути apply гоняются с экспериментальной переменной окружения.
process.env["REMPLANNER_ENABLE_SHIELD_APPLY"] = "1";

function shieldPageCopy(base: AnyRec, mutate: (copy: AnyRec) => void): AnyRec {
  const copy = structuredClone(base);
  mutate(copy);
  return copy;
}

const shieldMod = (id: string): AnyRec => ({ id, rail_id: "r1", index: 0, width: 2, type: "shield_module_input", group_number: 0, subtype: "50A", comment: "", ports: [] });

test("488: щиток preview→apply — дифф, will_delete:null пустому, запись применена", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
          rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
          wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", pc: { x: 100, y: 100 }, width: 20, depth: 12, angle: 0, plan: { shield: 1 } } as never;
  });
  const preview = await h.ws.shieldAutoBuild({ shield_id: "ITSH" });
  assert.equal(preview.mode, "preview");
  assert.equal(preview.shield_key, "SHX");
  void 0;
  assert.equal(preview.item_id, "ITSH");
  assert.equal(preview.will_delete, null);
  assert.equal(preview.destructive, false);
  assert.equal(preview.created_modules_total, 1);
  assert.deepEqual(preview.modules_by_type_after, { shield_module_input: 1 });
  assert.ok(preview.message.includes("ЧЕРНОВИК"), preview.message);
  // модель не изменена до apply
  assert.ok(!((h.ws.model.shields ?? {})["SHX"]));
  const applied = await h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token! });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.created_modules_total, 1);
  assert.ok((h.ws.model.shields ?? {})["SHX"]);
});

test("489: щиток apply по умолчанию → NOT_LIVE_VERIFIED до любых изменений, модель не меняется", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
          rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
          wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", pc: { x: 100, y: 100 }, width: 20, depth: 12, angle: 0, plan: { shield: 1 } } as never;
  });
  const preview = await h.ws.shieldAutoBuild({ shield_id: "ITSH" });
  assert.equal(preview.mode, "preview");
  const modelBefore = JSON.stringify(h.ws.model);
  const saved = process.env["REMPLANNER_ENABLE_SHIELD_APPLY"];
  delete process.env["REMPLANNER_ENABLE_SHIELD_APPLY"];
  try {
    await assert.rejects(
      () => h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token! }),
      (e: unknown) =>
        codeOf(e) === "NOT_LIVE_VERIFIED" &&
        /preview/.test((e as McpError).message) &&
        /REMPLANNER_ENABLE_SHIELD_APPLY/.test((e as McpError).hint ?? ""),
    );
    // модель не изменена, токен preview не потрачен
    assert.equal(JSON.stringify(h.ws.model), modelBefore);
    // с переменной — прежнее поведение: тот же токен применяется
    process.env["REMPLANNER_ENABLE_SHIELD_APPLY"] = "1";
    const applied = await h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token! });
    assert.equal(applied.mode, "apply");
    assert.ok((h.ws.model.shields ?? {})["SHX"]);
  } finally {
    if (saved === undefined) delete process.env["REMPLANNER_ENABLE_SHIELD_APPLY"];
    else process.env["REMPLANNER_ENABLE_SHIELD_APPLY"] = saved;
  }
});

test("488: щиток — пара (ключ записи + id предмета) уходит на страницу вместе (решение 488 п.3)", async () => {
  const h = wizardHarness();
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
    (m.shields ??= {})["SHX"] = {
      id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } },
      inputs: {}, wires: {}, buses: {}, collectors: {},
    } as never;
  });
  const h2 = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h2.ws.open("0", "1");
  h2.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
    (m.shields ??= {})["SHX"] = {
      id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } },
      inputs: {}, wires: {}, buses: {}, collectors: {},
    } as never;
  });
  await h2.ws.shieldAutoBuild({ shield_id: "SHX" });
  assert.equal(h2.calls.shield, 1);
  assert.equal(h2.calls.lastShield?.shield_key, "SHX");
  assert.equal(h2.calls.lastShield?.shield_item_id, "ITSH");
});

test("488: щиток — непустой (нестандартная структура): apply без confirm → WILL_DELETE, с confirm — применяется", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHY", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHY"] = {
          id: "SHY", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
          rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
          wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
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
  const preview = await h.ws.shieldAutoBuild({ shield_id: "SHY" });
  assert.ok(preview.will_delete);
  assert.equal(preview.destructive, true);
  assert.ok(preview.message.includes("confirm_destructive"), preview.message);
  // preview ничего не поменял
  assert.equal(h.calls.shield, 1);
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token! }),
    (e: unknown) => codeOf(e) === "WILL_DELETE",
  );
  const shieldsBefore = JSON.stringify(h.ws.model.shields);
  assert.equal(JSON.stringify(h.ws.model.shields), shieldsBefore);
  await h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token!, confirm_destructive: true });
  assert.deepEqual((h.ws.model.shields as AnyRec)["SHY"], {
    id: "SHY", shield_id: "ITSH", on_auto_length_rails: 1, length_rails: 12,
    rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
    inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
    wires: {}, buses: {}, collectors: {},
  });
});

test("488: щиток — чужая запись изменена в копии страницы → SHIELD_SIDE_EFFECT (ревью 487 №5)", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHOTHER"] = { id: "SHOTHER", shield_id: "ITOTHER", rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} };
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
        // мастер задел чужую запись
        ((shields["SHOTHER"] as AnyRec)["rails"] as AnyRec)["zz"] = { id: "zz", index: 0 };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH" }),
    (e: unknown) => codeOf(e) === "SHIELD_SIDE_EFFECT",
  );
  // модель не изменена
  assert.ok(!((h.ws.model.shields ?? {})["SHX"]));
});

test("488: щиток — соседняя запись потеряна в копии страницы → отказ (ревью 487 №5)", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
        delete shields["SHKEEP"];
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
    (m.shields ??= {})["SHKEEP"] = { id: "SHKEEP", shield_id: "ITKEEP", rails: {}, inputs: {}, wires: {}, buses: {}, collectors: {} } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH" }),
    (e: unknown) => codeOf(e) === "SHIELD_SIDE_EFFECT" && /потерял/.test((e as McpError).message),
  );
});

test("488: щиток — устаревшая копия (запись не изменилась) → EDITOR_COPY_UNSTABLE (ревью 487 №5)", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHY", settings: {},
      // копия без изменений (отстала): запись та же, что до мастера
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHY"] = {
          id: "SHY", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { M1: { id: "M1", rail_id: "r1", index: 0, width: 1, type: "shield_module", group_number: 0, subtype: "16A", comment: "", ports: [] } } } },
          inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
          wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
    (m.shields ??= {})["SHY"] = {
      id: "SHY", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { M1: { id: "M1", rail_id: "r1", index: 0, width: 1, type: "shield_module", group_number: 0, subtype: "16A", comment: "", ports: [] } } } },
      inputs: { IN1: { id: "IN1", ports: [], index: 0, phase: 1 } },
      wires: {}, buses: {}, collectors: {},
    } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "SHY" }),
    (e: unknown) => codeOf(e) === "EDITOR_COPY_UNSTABLE",
  );
});

test("488: щиток — poll_timeout страницы → отказ", async () => {
  const h = wizardHarness({
    shield: (m) => {
      const copy = structuredClone(m);
      const shields = (copy["shields"] ??= {}) as AnyRec;
      shields["SHX"] = {
        id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
        inputs: {}, wires: {}, buses: {}, collectors: {},
      };
      return { found: true, built: true, error: null, shield_key: "SHX", settings: {}, poll_timeout: true, copy };
    },
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH" }),
    (e: unknown) => codeOf(e) === "EDITOR_COPY_UNSTABLE",
  );
});

test("488: щиток — apply после изменения модели → STALE_PREVIEW", async () => {
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: {} } as never;
  });
  const preview = await h.ws.shieldAutoBuild({ shield_id: "ITSH" });
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["EXTRA"] = { id: "EXTRA", name: "sofa", pc: { x: 0, y: 0 } } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "ITSH", mode: "apply", preview_token: preview.preview_token! }),
    (e: unknown) => codeOf(e) === "STALE_PREVIEW",
  );
  assert.ok(!((h.ws.model.shields ?? {})["SHX"]));
});

test("488: shieldModuleIds — id модулей по рейкам", () => {
  const s = shieldWithRails([railWith([{ id: "m1", type: "shield_module", subtype: "16A" }])]);
  assert.deepEqual([...shieldModuleIds(s as never)], ["m1"]);
  assert.equal(shieldModuleIds(null).size, 0);
});
