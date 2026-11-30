// Этапы 488/491: мастера автопостроения — ТОЛЬКО ПРЕДПРОСМОТР (решение
// координатора по ревью 490). Юнит-тесты без сети: чистые функции src/wizards.ts
// (полный дифф воды, уникальная пара щитка, начальная структура), инъекция
// страницы при отсутствующем DOM (ревью 487 №6/№11), полный путь предпросмотра
// на моке адаптера (одноразовая страница, закрытие в finally, apply НЕТ).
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
  classifyWaterItem,
  isInitialShieldStructure,
  resolveShieldPair,
  shieldContent,
  shieldContentSummary,
  shieldIsEmpty,
  shieldModuleIds,
  waterDiff,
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
  assert.deepEqual(d.changed_pipes, []);
  assert.deepEqual(d.unexplained, []);
  // идентичность: пустой дифф
  const d0 = waterDiff(base, structuredClone(base));
  assert.equal(
    d0.added_nodes.length + d0.added_pipes.length + d0.changed_pipes.length + d0.removed_items.length +
    d0.removed_pipes.length + d0.moved_nodes.length + d0.unexplained.length, 0);
});

test("493: waterDiff — изменённая труба с прежним id (смена концов при том же id) → changed_pipes (493 №3)", () => {
  const base = waterModel();
  const next = structuredClone(base) as Model;
  const n = next as unknown as AnyRec;
  // труба TP1 под тем же id сменила конечный узел и длину — списки
  // добавления/удаления пусты, изменение видно в changed_pipes
  const tp1 = (n["pipes"] as AnyRec)["TP1"] as AnyRec;
  tp1["items"] = { N2: "waterspot" };
  tp1["length"] = 9.9;
  const d = waterDiff(base, next);
  assert.deepEqual(d.added_pipes, []);
  assert.deepEqual(d.removed_pipes, []);
  assert.deepEqual(d.changed_pipes.map((p) => p.id), ["TP1"]);
  assert.equal(d.changed_pipes[0]!.connected, 1);
  assert.equal(d.changed_pipes[0]!.length_m, 9.9);
  assert.deepEqual(d.merged_nodes, [], "узлы живы — объединения нет");
});

test("493: waterDiff — перенос существующего коллектора → moved_nodes (493 №3)", () => {
  const base = waterModel();
  const next = structuredClone(base) as Model;
  // N2 — коллектор (waterspot_collector): сменился pc при том же id
  (((next as unknown as AnyRec)["items"] as AnyRec)["N2"] as AnyRec)["pc"] = { x: 25, y: 20 };
  const d = waterDiff(base, next);
  assert.deepEqual(d.moved_nodes.map((m) => m.id), ["N2"]);
  assert.equal(d.moved_nodes[0]!.name, "waterspot_collector");
  assert.deepEqual(d.unexplained, [], "перенос коллектора объяснён — unexplained нет");
});

test("493: waterDiff — прочие необъяснённые изменения → unexplained (493 №3)", () => {
  const m = waterModel() as unknown as AnyRec;
  m["shields"] = { SH1: { id: "SH1", shield_id: "IT", rails: {} } };
  const base = m as unknown as Model;
  const next = structuredClone(base) as Model;
  const n = next as unknown as AnyRec;
  // существующий узел сменил комнату (не pc) — дифф воды это не объясняет
  ((n["items"] as AnyRec)["N1"] as AnyRec)["id_room"] = "R9";
  // запись вне items/pipes с тем же ключом изменилась
  (((n["shields"] as AnyRec)["SH1"] as AnyRec)["rails"] as AnyRec)["r9"] = { id: "r9", index: 0 };
  const d = waterDiff(base, next);
  assert.deepEqual(d.moved_nodes, [], "смена комнаты — не перенос");
  assert.ok(d.unexplained.some((u) => u.collection === "items" && u.id === "N1"), String(JSON.stringify(d.unexplained)));
  assert.ok(d.unexplained.some((u) => u.collection === "shields" && u.id === "SH1"), String(JSON.stringify(d.unexplained)));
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

// ---------- щиток: структура/пустота (ревью 487 №4) ----------

function railWith(mods: Partial<ShieldModule>[]): ShieldRail {
  const modules: Record<string, ShieldModule> = {};
  for (const m of mods) {
    const id = String(m.id ?? `m${Object.keys(modules).length + 1}`);
    modules[id] = { id, rail_id: "r1", index: 0, width: 1, type: "shield_module", group_number: 0, subtype: "16A", comment: "", ports: [], ...m } as ShieldModule;
  }
  return { id: "r1", index: 0, modules };
}

function shieldWithRails(rails: ShieldRail[]): Shield {
  const out: Record<string, ShieldRail> = {};
  for (const r of rails) out[r.id] = r;
  return { id: "SH", shield_id: "IT", rails: out, inputs: {}, wires: {}, buses: {}, collectors: {} } as unknown as Shield;
}

test("488: щиток в штатной начальной структуре — пуст (will_delete:null)", () => {
  const rec = initialShieldRecord();
  assert.equal(isInitialShieldStructure(rec), true);
  assert.equal(shieldIsEmpty(rec), true);
  assert.equal(shieldContent(rec).rails, 1);
  assert.equal(shieldContent(rec).inputs, 1);
  assert.equal(shieldIsEmpty(null), true);
});

test("491: эталон пустого щитка редактора (ui-ref-shield-empty, modules:{}) — пуст (ревью 490 №4)", () => {
  const fixture = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/ui-ref-shield-empty.json"), "utf8")) as { model?: { shields?: AnyRec } | AnyRec };
  const shields = ((fixture.model ?? fixture) as AnyRec)["shields"] as AnyRec | undefined;
  assert.ok(shields, "в эталоне есть записи щитка");
  for (const rec of Object.values(shields)) {
    assert.equal(isInitialShieldStructure(rec as never), true, "штатная структура: 1 рейка без модулей + штатный ввод");
    assert.equal(shieldIsEmpty(rec as never), true, "пустой щиток — build() ничего пользовательского не сотрёт");
  }
});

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
  assert.equal(isInitialShieldStructure(rec), true);
  const connected = structuredClone(rec);
  (((connected["inputs"] as AnyRec)["in1"] as AnyRec)["ports"] as AnyRec[])[0]!["connected"] = 1;
  assert.equal(isInitialShieldStructure(connected as never), false);
  const extraPort = structuredClone(rec);
  (((extraPort["inputs"] as AnyRec)["in1"] as AnyRec)["ports"] as AnyRec[]).push({ type: "shield_wire_earth", connected: 0 });
  assert.equal(isInitialShieldStructure(extraPort as never), false);
});

test("488: модули — не пусто, счётчики по типам", () => {
  const s = shieldWithRails([railWith([{ type: "shield_module_input" }, { type: "shield_module" }])]);
  const c = shieldContent(s as never);
  assert.equal(c.modules_total, 2);
  assert.deepEqual(c.modules_by_type, { shield_module_input: 1, shield_module: 1 });
  assert.equal(shieldIsEmpty(s as never), false);
  assert.match(shieldContentSummary(c), /модули: 2/);
});

// ---------- resolveShieldPair (решение 488 п.3) ----------

test("488: resolveShieldPair — по ключу записи и по предмету", () => {
  const m = {
    items: { ITSH: { id: "ITSH", name: "electric_shield" } },
    shields: { SHX: { id: "SHX", shield_id: "ITSH", rails: {} } },
  } as unknown as Model;
  const byKey = resolveShieldPair(m, "SHX");
  assert.deepEqual(byKey, { shield_key: "SHX", item_id: "ITSH", shield: (m.shields as AnyRec)["SHX"] });
  const byItem = resolveShieldPair(m, "ITSH");
  assert.equal(byItem.shield_key, "SHX");
  assert.equal(byItem.item_id, "ITSH");
});

test("488: resolveShieldPair — две записи на один предмет → SHIELD_AMBIGUOUS", () => {
  const m = {
    items: { ITSH: { id: "ITSH", name: "electric_shield" } },
    shields: { SHX: { id: "SHX", shield_id: "ITSH" }, SHY: { id: "SHY", shield_id: "ITSH" } },
  } as unknown as Model;
  assert.throws(() => resolveShieldPair(m, "ITSH"), (e: unknown) => codeOf(e) === "SHIELD_AMBIGUOUS");
});

test("488: resolveShieldPair — ключ записи ≠ поле id записи → SHIELD_AMBIGUOUS", () => {
  const m = {
    items: { ITSH: { id: "ITSH", name: "electric_shield" } },
    shields: { SHX: { id: "OTHER", shield_id: "ITSH" } },
  } as unknown as Model;
  assert.throws(() => resolveShieldPair(m, "SHX"), (e: unknown) => codeOf(e) === "SHIELD_AMBIGUOUS");
});

test("493: resolveShieldPair — id означает и запись A→B, и предмет A с записью C→A → SHIELD_AMBIGUOUS (493 №4)", () => {
  const m = {
    items: {
      A: { id: "A", name: "electric_shield" },
      B: { id: "B", name: "electric_shield" },
      C: { id: "C", name: "electric_shield" },
    },
    shields: {
      A: { id: "A", shield_id: "B" }, // ключ A → предмет B
      C: { id: "C", shield_id: "A" }, // предмет A → запись C
    },
  } as unknown as Model;
  assert.throws(() => resolveShieldPair(m, "A"), (e: unknown) => codeOf(e) === "SHIELD_AMBIGUOUS");
});

test("493: resolveShieldPair — оба пространства id дают одну пару — пара возвращается (493 №4)", () => {
  const m = {
    items: { ITSH: { id: "ITSH", name: "electric_shield" } },
    shields: { ITSH: { id: "ITSH", shield_id: "ITSH" } },
  } as unknown as Model;
  const p = resolveShieldPair(m, "ITSH");
  assert.deepEqual({ shield_key: p.shield_key, item_id: p.item_id }, { shield_key: "ITSH", item_id: "ITSH" });
});

test("488: resolveShieldPair — отказы NOT_FOUND / INVALID_ARGUMENT; предмет без записи — пустой ключ", () => {
  const m = {
    items: { ITSH: { id: "ITSH", name: "electric_shield" }, SOFA: { id: "SOFA", name: "sofa" } },
    shields: {},
  } as unknown as Model;
  assert.throws(() => resolveShieldPair(m, "NOPE"), (e: unknown) => codeOf(e) === "NOT_FOUND");
  assert.throws(() => resolveShieldPair(m, "SOFA"), (e: unknown) => codeOf(e) === "INVALID_ARGUMENT");
  const pair = resolveShieldPair(m, "ITSH");
  assert.equal(pair.shield_key, "");
  assert.equal(pair.item_id, "ITSH");
  assert.equal(pair.shield, null);
});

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

test("488: инъекция щитка, DOM отсутствует — обе настройки создают select С option, значение читается, элементы удалены", async () => {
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

test("491: water_auto_build_preview/shield_auto_build_preview в реестре PRO-гейтов", () => {
  const gated = proGatedTools();
  assert.ok(gated.includes("water_auto_build_preview"), "water_auto_build_preview в реестре");
  assert.ok(gated.includes("shield_auto_build_preview"), "shield_auto_build_preview в реестре (seniorOnly-группа щитка)");
  assert.ok(!gated.includes("water_auto_build"), "старого имени water_auto_build в реестре нет");
  assert.ok(!gated.includes("shield_auto_build"), "старого имени shield_auto_build в реестре нет");
});

test("491: офлайн — гейт тарифа до редактора (NOT_AVAILABLE_ON_TARIFF на free)", async () => {
  const client = await offlineClient();
  try {
    await client.callTool({ name: "project_open", arguments: { object_id: "1", plan_id: "1" } });
    for (const [name, args] of [["water_auto_build_preview", {}], ["shield_auto_build_preview", { shield_id: "1" }]] as const) {
      const res = await client.callTool({ name, arguments: { ...args } });
      const payload = JSON.parse(body(res)) as { code?: string };
      assert.equal(payload.code, "NOT_AVAILABLE_ON_TARIFF", `${name}: ${body(res).slice(0, 200)}`);
    }
  } finally {
    await client.close();
  }
});

test("491: water_auto_build_preview — nodes=false и pipes=false → INVALID_ARGUMENT (ядро, PRO-контекст)", async () => {
  const ctx = new ServerContext({ offlineFixture: FIXTURE, offlineTariff: "pro" });
  const ws = ctx.workspace();
  await assert.rejects(
    () => ws.waterAutoBuild({ nodes: false, pipes: false }),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => ws.waterAutoBuild({}),
    (e: unknown) => codeOf(e) === "INVALID_ARGUMENT" && /офлайн/.test((e as McpError).message),
  );
});

// ---------- полный путь с моком адаптера: ТОЛЬКО предпросмотр (491) ----------

import { Workspace, type WorkspaceDeps, type EditorLike } from "../../src/workspace.ts";
import type { LoadedModel } from "../../src/api.ts";
import type { WaterAutoBuildRaw, ShieldAutoBuildRaw, ShieldAutoBuildOpts } from "../../src/editor/adapter.ts";

const CORRIDOR = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/editor-corridor-3rooms.json"), "utf8")) as { model: Model };
const COMPAT = { global_version: null, planner_version: null, bundles: [], object_id: null, plan_id: null, present: {} };

type WizardHarness = {
  ws: Workspace;
  server: { saveId: string; model: AnyRec };
  calls: { water: number; shield: number; lastShield: ShieldAutoBuildOpts | null; sharedOpen: number; previewOpen: number; previewClosed: number; normalize: number };
  shared: EditorLike;
};

/** Одноразовая страница-предпросмотр: свой pageModel, счётчик close, blockedWrites.
 *  closeReject — отказ close() (493 №2): ошибка закрытия должна пробрасываться. */
function previewEditorMock(opts: {
  water?: (m: AnyRec) => WaterAutoBuildRaw;
  shield?: (m: AnyRec, o: ShieldAutoBuildOpts) => AnyRec;
  normalizeTransform?: (m: AnyRec) => void;
  blocked?: number;
  throwOnWater?: boolean;
  closeReject?: string;
}, calls: WizardHarness["calls"]): EditorLike {
  let pageModel: AnyRec | null = null;
  return {
    objectId: "0", planId: "1",
    async normalize(m) {
      calls.normalize++;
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
      if (opts.throwOnWater) throw new McpError("SITE_ERROR", "мок-сбой страницы");
      if (opts.water) return opts.water(pageModel ?? ({} as AnyRec));
      void o;
      return { built: true, error: null, warnings: [], created_items: [], removed_items: [], created_pipes: [], copy: structuredClone(pageModel ?? {}) };
    },
    async shieldAutoBuild(o) {
      calls.shield++;
      calls.lastShield = o;
      if (opts.shield) return opts.shield(pageModel ?? ({} as AnyRec), o) as ShieldAutoBuildRaw;
      return { found: true, built: true, error: null, shield_key: o.shield_key, settings: {}, copy: structuredClone(pageModel ?? {}) };
    },
    blockedWrites() { return opts.blocked ?? 0; },
    async save() { throw new Error("одноразовая страница не сохраняет"); },
    async renderPng() { return Buffer.from(""); },
    async compatInfo() { return COMPAT as never; },
    async close() {
      calls.previewClosed++;
      if (opts.closeReject) throw new Error(opts.closeReject);
    },
  };
}

function wizardHarness(opts: Parameters<typeof previewEditorMock>[0] = {}): WizardHarness {
  const server = { saveId: "s1", model: structuredClone(CORRIDOR.model) as unknown as AnyRec };
  const calls: WizardHarness["calls"] = { water: 0, shield: 0, lastShield: null, sharedOpen: 0, previewOpen: 0, previewClosed: 0, normalize: 0 };
  // общая страница редактора MCP: предпросмотром НЕ используется
  const shared: EditorLike = {
    objectId: "0", planId: "1",
    async normalize() { throw new Error("общая страница не должна использоваться предпросмотром"); },
    async save() { throw new Error("общая страница не сохраняет в тесте предпросмотра"); },
    async renderPng() { return Buffer.from(""); },
    async compatInfo() { return COMPAT as never; },
    async close() {},
  };
  const deps: WorkspaceDeps = {
    session: { cookies: [] } as never,
    async loadModel(): Promise<LoadedModel> {
      return { object_id: "0", plan_id: "1", save_id: server.saveId, units: "cm", data_empty: false, model: structuredClone(server.model) } as LoadedModel;
    },
    async openEditor() { calls.sharedOpen++; return shared; },
    async openPreviewEditor() { calls.previewOpen++; return previewEditorMock(opts, calls); },
  };
  return { ws: new Workspace(deps, { offline: false }), server, calls, shared };
}

const R1 = "_uwwgk";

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

test("491: вода — предпросмотр на одноразовой странице: рабочая модель не изменена, apply НЕТ", async () => {
  const h = wizardHarness({ water: (m) => ({ built: true, error: null, warnings: ["auto_build_water_pipes_no_pillars"], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy: waterCopy(m, R1) }), blocked: 3 });
  await h.ws.open("0", "1");
  const beforeJson = JSON.stringify(h.ws.model);
  const preview = await h.ws.waterAutoBuild({ nodes: true, pipes: true });
  assert.equal(h.calls.water, 1);
  // одноразовая страница, а не общая
  assert.equal(h.calls.previewOpen, 1);
  assert.equal(h.calls.sharedOpen, 0);
  // рабочая модель НЕ изменена
  assert.equal(JSON.stringify(h.ws.model), beforeJson);
  assert.ok(!((h.ws.model.items ?? {})["WSNEW"]));
  // в типе ответа НЕТ apply-полей
  assert.equal((preview as AnyRec)["mode"], undefined);
  assert.equal((preview as AnyRec)["preview_token"], undefined);
  assert.ok(!((preview as AnyRec)["out_of_scope"]));
  assert.deepEqual(preview.added_nodes.map((n) => n.id), ["WSNEW"]);
  assert.deepEqual(preview.added_pipes.map((p) => p.id), ["TPNEW"]);
  assert.deepEqual(preview.warnings, ["auto_build_water_pipes_no_pillars"]);
  // счётчик заблокированных записей одноразовой страницы — в ответе
  assert.equal(preview.blocked_writes, 3);
  // ответ — предложение с подсказкой инструментов воспроизведения
  assert.match(preview.message, /ПРЕДЛОЖЕНИЕ/);
  assert.match(preview.message, /item_add/);
  assert.match(preview.message, /pipe_add/);
  // одноразовая страница закрыта
  assert.equal(h.calls.previewClosed, 1);
  const stats = h.ws.lastWizardPreview();
  assert.equal(stats?.kind, "water");
  assert.equal(stats?.blocked_writes, 3);
  assert.equal(stats?.page_closed, true);
});

test("491: вода — страница закрыта в finally даже при ошибке мастера", async () => {
  const h = wizardHarness({ throwOnWater: true });
  await h.ws.open("0", "1");
  await assert.rejects(() => h.ws.waterAutoBuild({}), (e: unknown) => codeOf(e) === "SITE_ERROR");
  assert.equal(h.calls.previewClosed, 1, "одноразовая страница закрыта при ошибке");
  assert.equal(h.ws.lastWizardPreview()?.page_closed, true);
});

test("493: вода — отказ закрытия страницы пробрасывается после успешного build, page_closed не ставится (493 №2)", async () => {
  const h = wizardHarness({ closeReject: "context.close: цельная страница не закрыта" });
  await h.ws.open("0", "1");
  await assert.rejects(
    () => h.ws.waterAutoBuild({}),
    (e: unknown) => e instanceof Error && /context.close/.test(e.message),
    "ошибка закрытия видна клиенту вместо успешного результата",
  );
  assert.equal(h.calls.previewClosed, 1, "close вызван");
  assert.equal(h.ws.lastWizardPreview()?.page_closed ?? false, false, "page_closed=true только после подтверждения");
});

test("493: вода — отказ закрытия после НЕУСПЕШНОГО build: ошибка закрытия пробрасывается, page_closed=false (493 №2)", async () => {
  const h = wizardHarness({ throwOnWater: true, closeReject: "close broken" });
  await h.ws.open("0", "1");
  await assert.rejects(
    () => h.ws.waterAutoBuild({}),
    (e: unknown) => e instanceof Error && /close broken/.test(e.message),
    "отказ close не подавлен даже при ошибке мастера",
  );
  assert.equal(h.calls.previewClosed, 1);
  assert.equal(h.ws.lastWizardPreview()?.page_closed ?? false, false);
});

test("493: вода — изменённая труба с прежним id в предложении (changed_pipes, 493 №3)", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
      // существующая труба TP0 (добавлена в рабочую модель ниже) под тем же id сменила концы
      ((copy["pipes"] as AnyRec)["TP0"] as AnyRec)["items"] = { WSNEW: "waterspot" };
      return { built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy };
    },
  });
  await h.ws.open("0", "1");
  h.ws.apply("pipe_add", (m) => {
    (m.pipes ??= {})["TP0"] = { id: "TP0", type: "water_pipe", length: 2, items: {} } as never;
  });
  const preview = await h.ws.waterAutoBuild({});
  assert.deepEqual(preview.changed_pipes.map((p) => p.id), ["TP0"]);
  assert.match(preview.message, /изменил бы трубы: 1/);
  assert.doesNotMatch(preview.message, /изменений нет/);
});

test("493: вода — необъяснённые изменения: warning «неполным», никогда «изменений нет» (493 №3)", async () => {
  const h = wizardHarness({
    water: (m) => {
      const copy = waterCopy(m, R1);
      // существующий предмет сменил комнату — дифф воды это не объясняет
      const id = Object.keys(copy["items"] as AnyRec).find((k) => k !== "WSNEW")!;
      ((copy["items"] as AnyRec)[id] as AnyRec)["id_room"] = "RZZ";
      return { built: true, error: null, warnings: [], created_items: ["WSNEW"], removed_items: [], created_pipes: ["TPNEW"], copy };
    },
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["S1"] = { id: "S1", name: "sofa", pc: { x: 5, y: 5 } } as never;
  });
  const preview = await h.ws.waterAutoBuild({});
  assert.ok(preview.unexplained.some((u) => u.collection === "items" && u.id === "S1"), JSON.stringify(preview.unexplained));
  assert.ok(preview.warnings.some((w) => w.includes("неполным")), JSON.stringify(preview.warnings));
  assert.match(preview.message, /необъяснённых изменений/);
  assert.doesNotMatch(preview.message, /изменений нет/);
  // рабочая модель не изменена
  assert.ok(h.ws.model.items?.["S1"]);
});

test("491: вода — poll_timeout страницы → отказ без мутации (ревью 487 №5)", async () => {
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
  assert.equal(h.calls.previewClosed, 1);
});

test("491: вода — созданные id берутся из итоговых словарей: призрачный id страницы не попадает в дифф (ревью 487 №7)", async () => {
  const h = wizardHarness({
    water: (m) => ({ built: true, error: null, warnings: [], created_items: ["WSNEW", "GHOST"], removed_items: [], created_pipes: ["TPNEW", "PGHOST"], copy: waterCopy(m, R1) }),
  });
  await h.ws.open("0", "1");
  const preview = await h.ws.waterAutoBuild({});
  assert.deepEqual(preview.added_nodes.map((e) => e.id), ["WSNEW"]);
  assert.deepEqual(preview.added_pipes.map((e) => e.id), ["TPNEW"]);
});

test("491: атомарность — расхождение стен страницы с рабочей копией: отказ без мутации", async () => {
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

test("491: вода — потеря чужой коллекции в копии страницы (щиток, предмет) → отказ (ревью 487 №5)", async () => {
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

test("491: вода — деструктивный дифф (удаление существующего узла) — только в предложении, модель не тронута", async () => {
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
  assert.ok(!((h.ws.model.items ?? {})["EXOLD"] === undefined), "существующий узел на месте");
  assert.ok((h.ws.model.items ?? {})["EXOLD"]);
  assert.ok(!((h.ws.model.items ?? {})["WSNEW"]), "нового узла из предложения в модели нет");
});

// ---------- щиток: полный путь предпросмотра ----------

function shieldPageCopy(base: AnyRec, mutate: (copy: AnyRec) => void): AnyRec {
  const copy = structuredClone(base);
  mutate(copy);
  return copy;
}

const shieldMod = (id: string): AnyRec => ({ id, rail_id: "r1", index: 0, width: 2, type: "shield_module_input", group_number: 0, subtype: "50A", comment: "", ports: [] });

test("491: щиток — предпросмотр: дифф, will_delete:null пустому, модель не изменена, страница закрыта", async () => {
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
    blocked: 2,
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", pc: { x: 100, y: 100 }, width: 20, depth: 12, angle: 0, plan: { shield: 1 } } as never;
  });
  const before = JSON.stringify(h.ws.model);
  const preview = await h.ws.shieldAutoBuild({ shield_id: "ITSH" });
  assert.equal(preview.shield_key, "SHX");
  assert.equal(preview.item_id, "ITSH");
  assert.equal(preview.will_delete, null);
  assert.equal(preview.created_modules_total, 1);
  assert.deepEqual(preview.modules_by_type_after, { shield_module_input: 1 });
  assert.equal(preview.blocked_writes, 2);
  // ответ — предложение: состав по группам, черновик, подсказка shield_*
  assert.match(preview.message, /ПРЕДЛОЖЕНИЕ|предпросмотр/);
  assert.match(preview.message, /ЧЕРНОВИК/);
  assert.match(preview.message, /shield_module_add/);
  assert.match(preview.message, /не заменяет расчёт|НЕ ЗАМЕНА РАСЧЁТА/);
  // модель не изменена
  assert.equal(JSON.stringify(h.ws.model), before);
  assert.ok(!((h.ws.model.shields ?? {})["SHX"]));
  // одноразовая страница, а не общая; закрыта
  assert.equal(h.calls.sharedOpen, 0);
  assert.equal(h.calls.previewOpen, 1);
  assert.equal(h.calls.previewClosed, 1);
  const stats = h.ws.lastWizardPreview();
  assert.equal(stats?.kind, "shield");
  assert.equal(stats?.page_closed, true);
});

test("491: щиток — пара (ключ записи + id предмета) уходит на страницу вместе (решение 488 п.3)", async () => {
  const setup = (ws: Workspace): void => {
    ws.apply("item_add", (m) => {
      (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
      (m.shields ??= {})["SHX"] = {
        id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } },
        inputs: {}, wires: {}, buses: {}, collectors: {},
      } as never;
    });
  };
  const h = wizardHarness();
  await h.ws.open("0", "1");
  setup(h.ws);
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
  setup(h2.ws);
  await h2.ws.shieldAutoBuild({ shield_id: "SHX" });
  assert.equal(h2.calls.shield, 1);
  assert.equal(h2.calls.lastShield?.shield_key, "SHX");
  assert.equal(h2.calls.lastShield?.shield_item_id, "ITSH");
});

test("493: щиток — страница вернула чужой ключ записи → SHIELD_PAIR_MISMATCH (493 №4)", async () => {
  // пара выбрана по ключу SHX (→ ITSH); страница вернула ключ SHOTHER — не выбранный
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHOTHER", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHOTHER"] = {
          id: "SHOTHER", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
    (m.shields ??= {})["SHX"] = { id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } }, inputs: {}, wires: {}, buses: {}, collectors: {} } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "SHX" }),
    (e: unknown) => codeOf(e) === "SHIELD_PAIR_MISMATCH",
  );
  // модель не изменена, страница закрыта
  assert.ok(!((h.ws.model.shields ?? {})["SHOTHER"]));
  assert.equal(h.calls.previewClosed, 1);
});

test("493: щиток — запись в копии ссылается на другой предмет → SHIELD_PAIR_MISMATCH (493 №4)", async () => {
  // пара выбрана по ключу SHX (→ ITSH), страница вернула ключ SHX, но запись
  // ссылается на ITOTHER
  const h = wizardHarness({
    shield: (m) => ({
      found: true, built: true, error: null, shield_key: "SHX", settings: {},
      copy: shieldPageCopy(m, (copy) => {
        const shields = (copy["shields"] ??= {}) as AnyRec;
        shields["SHX"] = {
          id: "SHX", shield_id: "ITOTHER", rails: { r1: { id: "r1", index: 0, modules: { MOD1: shieldMod("MOD1") } } },
          inputs: {}, wires: {}, buses: {}, collectors: {},
        };
      }),
    }),
  });
  await h.ws.open("0", "1");
  h.ws.apply("item_add", (m) => {
    (m.items ??= {})["ITSH"] = { id: "ITSH", name: "electric_shield", plan: { shield: 1 } } as never;
    (m.shields ??= {})["SHX"] = { id: "SHX", shield_id: "ITSH", rails: { r1: { id: "r1", index: 0, modules: {} } }, inputs: {}, wires: {}, buses: {}, collectors: {} } as never;
  });
  await assert.rejects(
    () => h.ws.shieldAutoBuild({ shield_id: "SHX" }),
    (e: unknown) => codeOf(e) === "SHIELD_PAIR_MISMATCH",
  );
});

test("491: щиток — непустой (нестандартная структура): will_delete с составом, модель не тронута", async () => {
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
  const before = JSON.stringify(h.ws.model);
  const preview = await h.ws.shieldAutoBuild({ shield_id: "SHY" });
  assert.ok(preview.will_delete);
  assert.match(preview.message, /стёр бы/);
  // предпросмотр ничего не поменял и не предложил apply
  assert.equal(JSON.stringify(h.ws.model), before);
  assert.equal((preview as AnyRec)["mode"], undefined);
  assert.equal((preview as AnyRec)["preview_token"], undefined);
  assert.equal((preview as AnyRec)["destructive"], undefined);
});

test("491: щиток — чужая запись изменена в копии страницы → SHIELD_SIDE_EFFECT (ревью 487 №5)", async () => {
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
  assert.equal(h.calls.previewClosed, 1);
});

test("491: щиток — соседняя запись потеряна в копии страницы → отказ (ревью 487 №5)", async () => {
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

test("491: щиток — устаревшая копия (запись не изменилась) → EDITOR_COPY_UNSTABLE (ревью 487 №5)", async () => {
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
  assert.equal(h.calls.previewClosed, 1);
});

test("491: щиток — poll_timeout страницы → отказ", async () => {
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
  assert.equal(h.calls.previewClosed, 1);
});

test("488: shieldModuleIds — id модулей по рейкам", () => {
  const s = shieldWithRails([railWith([{ id: "m1", type: "shield_module", subtype: "16A" }])]);
  assert.deepEqual([...shieldModuleIds(s as never)], ["m1"]);
  assert.equal(shieldModuleIds(null).size, 0);
});
