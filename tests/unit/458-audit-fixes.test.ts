// Этап 458: исправление находок ревью 455 (этап 451, аудит P0).
// Офлайн: синтетическая фикстура 451 и модели, собранные в тесте; никаких
// адресов, ЖК, семей и реальных ID. Покрытие:
//   №1 — противоречие чистового обмера → не pass; боковое положение стула;
//   №2 — из препятствий исключается только текущий стол и его стулья;
//   №3 — валидация входа в общем входе модуля (INVALID_ARGUMENT, никогда pass);
//   №4 — врезка по явной связи (route_length.riser) или однозначной на плане;
//   №5 — привязка к комнате по ID и полигону; запрошенные створки сверяются;
//   №6 — MCP-инструмент audit_layout (tools/list, tools/call = прямой вызов);
//   №7 — ключ unknown содержит сторону, сравнение сценариев без «нет проверки»;
//   №8 — сценарный допуск сравнения в профиле (dimension_tolerance_mm).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { auditLayout, type AuditInput, type AuditReport, type AuditResult, type ScenarioProfile, type SurveyEntry, type SurveyRecord } from "../../src/audit/index.ts";
import { auditModelInput } from "../../src/audit/model-input.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import type { Model } from "../../src/model/types.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json");
const envelope = (): { model: Model } => JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: Model };

/** Поверхностная копия модели с правками (модель фикстуры не мутируется). */
function model(patch: (m: Model) => void): Model {
  const m = envelope().model;
  patch(m);
  return m;
}

const FRIDGE_DOOR: SurveyEntry = { kind: "door_swing", id: "d-frg", source: "паспорт холодильника", date: "2026-11-20", element: "frg1", front: "y-", swing: "hinged", leaf_mm: 600, open_angle_deg: 90 };
const PMM_DOOR: SurveyEntry = { kind: "door_swing", id: "d-pmm", source: "паспорт ПММ", date: "2026-11-20", element: "pmm1", front: "y-", swing: "drop", leaf_mm: 550 };

function survey(entries: SurveyEntry[] = [FRIDGE_DOOR, PMM_DOOR], extra: Partial<SurveyRecord> = {}): SurveyRecord {
  return { id: "survey-458", entries, ...extra };
}

const ONE: ScenarioProfile = { id: "one", label: "один жилец", basis: "тестовые пороги", kitchen: { min_passage_mm: 550, chair_pullout_mm: 300, chair_sides: ["y+"] } };

function run(s: SurveyRecord, scenarios: ScenarioProfile[] = [ONE], m: unknown = envelope().model): AuditReport {
  return auditLayout({ model: m, survey: s, scenarios } satisfies AuditInput);
}

function find(rep: AuditReport, key: string, scenario: string | null): AuditResult {
  const r = rep.results.find((x) => x.key === key && x.scenario === scenario);
  assert.ok(r, `нет результата ${key} / ${scenario}; есть: ${rep.results.map((x) => `${x.key}/${x.scenario}`).join(", ")}`);
  return r;
}

const CHAIR = "kitchen.passage.tbl1.y+.chair";
const DOOR_FRG = "kitchen.passage.tbl1.y+.door.frg1";

// ---------------------------------------------------------------- №1

test("458 №1: чистовой обмер против модели — проход не «pass», модельная оценка сохранена", () => {
  const dim = (value: number): SurveyEntry => ({ kind: "dimension", id: "m-d", source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "depth", value_mm: value, state: "finish" });
  const tol: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, dimension_tolerance_mm: 5 } };
  // обмер глубины 900 мм против модельных 700 мм → unknown, факт по модели 600 мм
  const rep = run(survey([dim(900)]), [tol]);
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "unknown");
  assert.deepEqual(chair.fact, { value: 600, unit: "mm" });
  assert.match(chair.explanation, /противоречит модели 700 мм/);
  assert.match(chair.needs.join(" "), /контур стола tbl1/);
  assert.ok(chair.sources.includes("survey:m-d"));
  // в пределах допуска — обычный расчёт
  assert.equal(find(run(survey([dim(700)]), [tol]), CHAIR, "one").status, "pass");
  // допуск сравнения не задан в профиле — unknown с конкретным запросом
  const noTol = find(run(survey([dim(900)])), CHAIR, "one");
  assert.equal(noTol.status, "unknown");
  assert.match(noTol.needs.join(" "), /dimension_tolerance_mm/);
  // ширина для стороны y+ не релевантна — проход считается по модели
  const wdim: SurveyEntry = { kind: "dimension", id: "m-w", source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "width", value_mm: 900, state: "finish" };
  assert.equal(find(run(survey([wdim]), [tol]), CHAIR, "one").status, "pass");
});

test("458 №1: препятствие напротив свободного конца не ограничивает стул в его полосе", () => {
  // шкаф 40×40 у свободного конца стола 1100 мм (стул в центре по модели)
  const m = model((mm) => {
    (mm.items as Record<string, unknown>)["cab1"] = { id: "cab1", name: "cabinet", pc: { x: 280, y: 200 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });
  const rep = run(survey(), [ONE], m);
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "pass");
  assert.deepEqual(chair.fact, { value: 600, unit: "mm" });
  assert.match(chair.explanation, /стул chr1 \(модель\)/);
  // обмер бокового положения стула у свободного конца — полоса сдвинута, шкаф ограничивает
  const cp: SurveyEntry = { kind: "chair_position", id: "cp1", source: "замер", date: "2026-11-20", element: "tbl1", side: "y+", offset_mm: 450, seat_width_mm: 400 };
  const moved = run(survey([cp]), [ONE], m);
  const shifted = find(moved, CHAIR, "one");
  assert.equal(shifted.status, "conflict");
  assert.deepEqual(shifted.fact, { value: 50, unit: "mm" });
  assert.ok(shifted.objects.includes("cab1"));
  assert.ok(shifted.sources.includes("survey:cp1"));
  assert.match(shifted.explanation, /из обмера/);
});

// ---------------------------------------------------------------- №2

test("458 №2: второй стол в полосе прохода — конфликт, ID ограничителя, 100 мм", () => {
  const m = model((mm) => {
    (mm.items as Record<string, unknown>)["tbl2"] = { id: "tbl2", name: "dining_table", pc: { x: 200, y: 205 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });
  // стул chr1 контуром пересекает оба стола: без явной привязки он не
  // исключается из препятствий (этап 461, ревью №2), поэтому привязка задана
  const bound: SurveyEntry = { kind: "chair_position", id: "cp-chr1", source: "замер", date: "2026-11-20", element: "tbl1", chair: "chr1", side: "y+", offset_mm: 0, seat_width_mm: 400 };
  const rep = run(survey([FRIDGE_DOOR, PMM_DOOR, bound]), [ONE], m);
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "conflict");
  assert.deepEqual(chair.fact, { value: 100, unit: "mm" });
  assert.ok(chair.objects.includes("tbl2"), `в объектах нет tbl2: ${chair.objects.join(", ")}`);
  assert.match(chair.explanation, /tbl2/);
  assert.ok(!rep.results.some((r) => r.key.includes("chair_binding")), "при явной привязке запроса принадлежности быть не должно");
});

// ---------------------------------------------------------------- №3

test("458 №3: ошибочные записи обмеров и профилей — INVALID_ARGUMENT с путём поля", () => {
  const base = { model: envelope().model, scenarios: [ONE] as ScenarioProfile[] };
  // revision_access без access — раньше молча давал «pass»
  assert.throws(
    () => auditLayout({ ...base, survey: { id: "s", entries: [{ kind: "revision_access", id: "r1", source: "осмотр", date: "2026-11-20", element: "dc1" } as unknown as SurveyEntry] } }),
    /survey\.entries\[0\]\.access/,
  );
  // finish_floor_level со state=finish без значения — раньше давал «pass»
  assert.throws(
    () => auditLayout({ ...base, survey: { id: "s", entries: [{ kind: "finish_floor_level", id: "f1", source: "замер", date: "2026-11-20", element: "bath", datum: "плита", state: "finish" } as unknown as SurveyEntry] } }),
    /finish_floor_level\.value_mm|entries\[0\]\.value_mm/,
  );
  // min_passage_mm: null — раньше превращался в ноль
  assert.throws(
    () => auditLayout({ ...base, survey: survey(), scenarios: [{ id: "a", label: "a", kitchen: { min_passage_mm: null as unknown as number, chair_pullout_mm: 300, chair_sides: ["y+"] } }] }),
    /min_passage_mm/,
  );
  // не конечное и отрицательное значение, неизвестный kind, плохая дата
  assert.throws(
    () => auditLayout({ ...base, survey: survey([{ kind: "dimension", id: "d1", source: "s", date: "2026-11-20", element: "tbl1", quantity: "width", value_mm: -5, state: "finish" }]) }),
    /value_mm/,
  );
  assert.throws(
    () => auditLayout({ ...base, survey: survey([{ kind: "dimension", id: "d1", source: "s", date: "2026-11-20", element: "tbl1", quantity: "width", value_mm: Number.POSITIVE_INFINITY, state: "finish" } as unknown as SurveyEntry]) }),
    /конечное/,
  );
  assert.throws(
    () => auditLayout({ ...base, survey: survey([{ kind: "mystery", id: "d1", source: "s", date: "2026-11-20", element: "x" } as unknown as SurveyEntry]) }),
    /kind/,
  );
  assert.throws(
    () => auditLayout({ ...base, survey: survey([{ kind: "dimension", id: "d1", source: "s", date: "20.11.2026", element: "tbl1", quantity: "width", value_mm: 100, state: "finish" }]) }),
    /date/,
  );
  // повтор id записи и сценария; пустые реквизиты
  assert.throws(
    () => auditLayout({ ...base, survey: survey([FRIDGE_DOOR, { ...FRIDGE_DOOR }]) }),
    /повтор id записи/,
  );
  assert.throws(() => auditLayout({ ...base, survey: survey(), scenarios: [ONE, ONE] }), /повтор id сценария/);
  assert.throws(() => auditLayout({ ...base, survey: { id: "", entries: [] } }), /survey\.id/);
  assert.throws(() => auditLayout({ ...base, survey: survey(), scenarios: [] }), /хотя бы один профиль/);
  // модель — не объект и не схема импорта
  assert.throws(() => auditLayout({ model: "план", survey: survey(), scenarios: [ONE] }), /INVALID_ARGUMENT|модель/);
  assert.throws(() => auditLayout({ model: { walls: "bad" }, survey: survey(), scenarios: [ONE] }), /валидация|walls/);
});

// ---------------------------------------------------------------- №4

const BATH_SURVEY = (route: { riser?: string } = {}, extra: SurveyEntry[] = []): SurveyEntry[] => [
  { kind: "elevation", id: "e-out", source: "паспорт", date: "2026-11-20", element: "snk1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
  { kind: "elevation", id: "e-in1", source: "замер", date: "2026-11-20", element: "dc1", role: "inlet", value_mm: 100, datum: "плита", state: "rough" },
  { kind: "elevation", id: "e-in2", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 300, datum: "плита", state: "rough" },
  { kind: "route_length", id: "r-snk", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", ...route },
  { kind: "engineer_param", id: "p-snk", source: "инженер ВК", date: "2026-11-21", element: "snk1", slope: 0.02, document: "схема ВК" },
  ...extra,
];

const TWO_RISERS = model((mm) => {
  (mm.items as Record<string, unknown>)["dc2"] = { id: "dc2", name: "drainage_column", pc: { x: 450, y: 180 }, angle: 0, width: 15, height: 15, self_height: 80, plan: { furniture: 1 }, id_room: "bath" };
});

const GRAVITY_SNK = "bathroom.bath.gravity.snk1";

test("458 №4: две врезки без связи — unknown при любом порядке записей, явная связь решает", () => {
  // неоднозначно: у обоих стояков есть inlet — порядок записей не определяет вывод
  const a = find(run(survey(BATH_SURVEY()), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(a.status, "unknown");
  assert.match(a.needs.join(" "), /врезка неоднозначна/);
  assert.match(a.needs.join(" "), /route_length\.riser/);
  const swapped = survey([...BATH_SURVEY()].slice(0, 1).concat([
    BATH_SURVEY()[2]!, BATH_SURVEY()[1]!, ...BATH_SURVEY().slice(3),
  ]));
  const b = find(run(swapped, [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(b.status, "unknown");
  assert.deepEqual(b.needs, a.needs);
  // явная связь: route.riser = dc2 → врезка dc2, перепад отрицательный → конфликт
  const toDc2 = BATH_SURVEY({ riser: "dc2" });
  const c = find(run(survey(toDc2), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(c.status, "conflict");
  assert.deepEqual(c.fact, { value: -120, unit: "mm" });
  assert.ok(c.objects.includes("dc2"));
  // явная связь на другую врезку — другой результат того же замера
  const toDc1 = find(run(survey(BATH_SURVEY({ riser: "dc1" })), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(toDc1.status, "unknown");
  assert.match(toDc1.explanation, /не допуск к монтажу/);
  // указан неизвестный стояк — unknown с конкретным запросом
  const ghost = find(run(survey(BATH_SURVEY({ riser: "dcX" })), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(ghost.status, "unknown");
  assert.match(ghost.needs.join(" "), /dcX/);
  // унитаз связан с dc1 трубой на плане: врезка однозначна, запись чужого стояка не берётся
  const wcEntries: SurveyEntry[] = [
    ...BATH_SURVEY(),
    { kind: "elevation", id: "e-out-wc", source: "паспорт унитаза", date: "2026-11-20", element: "wc1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
    { kind: "route_length", id: "r-wc", source: "замер по трассе", date: "2026-11-20", element: "wc1", value_mm: 1500, state: "rough" },
    { kind: "engineer_param", id: "p-wc", source: "инженер ВК", date: "2026-11-21", element: "wc1", slope: 0.02, document: "схема ВК" },
  ];
  const wc = find(run(survey(wcEntries), [ONE], TWO_RISERS), "bathroom.bath.gravity.wc1", null);
  assert.equal(wc.status, "unknown");
  assert.match(wc.explanation, /не допуск к монтажу/);
  assert.ok(wc.objects.includes("dc1") && !wc.objects.includes("dc2"), `объекты: ${wc.objects.join(", ")}`);
});

// ---------------------------------------------------------------- №5

test("458 №5: кухня не распознана — unknown, а не «прошло» для произвольной комнаты", () => {
  const m = model((mm) => {
    (mm.rooms2 as Record<string, { zones?: Array<{ name?: string }> }>)["kit"]!.zones = [{ name: "Гостиная" }];
  });
  const rep = run(survey(), [ONE], m);
  const room = find(rep, "kitchen.room", "one");
  assert.equal(room.status, "unknown");
  assert.match(room.needs.join(" "), /survey\.rooms\.kitchen/);
  assert.ok(!rep.results.some((r) => r.key.startsWith("kitchen.passage")));
  // явное указание кухни возвращает проверки
  const rep2 = run(survey([], { rooms: { kitchen: ["kit"] } }), [ONE], m);
  assert.ok(rep2.results.some((r) => r.key === CHAIR));
});

test("458 №5: предмет без id_room внутри полигона кухни учитывается, чужой id_room не скрывает", () => {
  const noIdRoom = model((mm) => {
    delete (mm.items as Record<string, Record<string, unknown>>)["frg1"]!["id_room"];
  });
  const rep = run(survey(), [ONE], noIdRoom);
  assert.equal(find(rep, DOOR_FRG, "one").status, "conflict");
  // ошибочный id_room (санузел), но предмет стоит в полигоне кухни — находится по полигону
  const wrongRoom = model((mm) => {
    (mm.items as Record<string, Record<string, unknown>>)["frg1"]!["id_room"] = "bath";
  });
  assert.equal(find(run(survey(), [ONE], wrongRoom), DOOR_FRG, "one").status, "conflict");
});

test("458 №5: запрошенная створка, которой нет среди техники кухни, — unknown, не not_applicable", () => {
  const ghost: ScenarioProfile = { id: "g", label: "створка-призрак", kitchen: { ...ONE.kitchen!, open_doors: ["ghost1"] } };
  const rep = run(survey(), [ghost]);
  const missing = find(rep, "kitchen.passage.tbl1.door.ghost1", "g");
  assert.equal(missing.status, "unknown");
  assert.match(missing.needs.join(" "), /ghost1/);
  assert.ok(!rep.results.some((r) => r.key.endsWith(".doors") && r.status === "not_applicable" && r.scenario === "g"));
  // техника вне кухни не заменяет запрошенную створку
  const away = model((mm) => {
    (mm.items as Record<string, Record<string, unknown>>)["frg1"]!["pc"] = { x: 500, y: 100 };
    (mm.items as Record<string, Record<string, unknown>>)["frg1"]!["id_room"] = "bath";
  });
  const rep2 = run(survey(), [ghost], away);
  assert.equal(find(rep2, "kitchen.passage.tbl1.door.ghost1", "g").status, "unknown");
});

// ---------------------------------------------------------------- №7

test("458 №7: ключ unknown содержит сторону; в сравнении нет «нет проверки»", () => {
  const half: ScenarioProfile = { id: "half", label: "без минимума", kitchen: { chair_pullout_mm: 300, chair_sides: ["y+"] } };
  const rep = run(survey(), [ONE, half]);
  const u = find(rep, CHAIR, "half");
  assert.equal(u.status, "unknown");
  assert.match(u.needs.join(" "), /min_passage_mm/);
  const row = rep.comparison.find((r) => r.key === CHAIR);
  assert.ok(row);
  assert.deepEqual(row.statuses, { one: "pass", half: "unknown" });
  assert.equal(row.differs, true);
});

// ---------------------------------------------------------------- №8

test("458 №8: сценарный допуск сравнения — в профиле, два профиля судят один замер по-разному", () => {
  const dim: SurveyEntry = { kind: "dimension", id: "m-d", source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "depth", value_mm: 900, state: "finish" };
  const strict: ScenarioProfile = { id: "strict", label: "строгий", kitchen: { ...ONE.kitchen!, dimension_tolerance_mm: 5 } };
  const loose: ScenarioProfile = { id: "loose", label: "грубый", kitchen: { ...ONE.kitchen!, dimension_tolerance_mm: 250 } };
  const rep = run(survey([dim], { tolerance_mm: 5 }), [strict, loose]);
  assert.equal(find(rep, CHAIR, "strict").status, "unknown");
  assert.equal(find(rep, CHAIR, "loose").status, "pass");
  // ручная сверка — по погрешности измерения survey.tolerance_mm, от профилей не зависит
  const manual = find(rep, "manual.dimension.tbl1.depth", null);
  assert.equal(manual.status, "conflict");
  assert.deepEqual(manual.criterion, { op: "|Δ|<=", value: 5, unit: "mm" });
});

// ---------------------------------------------------------------- №6

type ToolCallResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

function parsedTool(r: ToolCallResult): unknown {
  const first = r.content?.find((c) => "text" in c);
  assert.ok(first && typeof first.text === "string", "ответ без text content");
  return JSON.parse(first.text) as unknown;
}

async function mcpClient(): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: join(import.meta.dirname, "..", "fixtures", "anon-rect-4000x3000.json") });
  const server = buildServer(ctx);
  const client = new Client({ name: "458-audit-mcp", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

test("458 №6: audit_layout в tools/list — read-only аннотации, вызов равен прямому", async () => {
  const client = await mcpClient();
  try {
    const { tools } = await client.listTools();
    const def = tools.find((t) => t.name === "audit_layout");
    assert.ok(def, "инструмент audit_layout не зарегистрирован");
    assert.deepEqual(def.annotations, { readOnlyHint: true, openWorldHint: false });

    const sv = survey();
    const scenarios = [ONE];
    const direct = auditLayout({ model: auditModelInput(envelope()), survey: sv, scenarios });
    const call = (await client.callTool({ name: "audit_layout", arguments: { model: envelope(), survey: sv, scenarios } })) as ToolCallResult;
    assert.equal(call.isError, undefined);
    assert.deepEqual(parsedTool(call), direct);
    // конверт {model: …} тоже принимается
    const call2 = (await client.callTool({ name: "audit_layout", arguments: { model: envelope(), survey: sv, scenarios } })) as ToolCallResult;
    assert.deepEqual(parsedTool(call2), direct);
  } finally {
    await client.close();
  }
});

test("458 №6: неверный вход через MCP — структурированная ошибка, сеть не нужна", async () => {
  const client = await mcpClient();
  try {
    const call = (await client.callTool({
      name: "audit_layout",
      arguments: { model: envelope(), survey: { id: "s", entries: [{ kind: "revision_access", id: "r", source: "x", date: "2026-11-20", element: "dc1" }] }, scenarios: [ONE] },
    })) as ToolCallResult;
    assert.equal(call.isError, true);
    const text = call.content?.map((c) => ("text" in c ? c.text : "")).join("\n") ?? "";
    assert.match(text, /INVALID_ARGUMENT/);
    assert.match(text, /access/);
  } finally {
    await client.close();
  }
});
