// Этап 461: фикс-2 по повторному ревью 460 (частично закрытые №1–4).
// Офлайн: синтетическая фикстура 451 и модели, собранные в тесте.
//   №1 — несколько chair_position одной стороны: учитываются все (худший
//        случай), пересечение полос — конфликт данных → unknown; несколько
//        чистовых обмеров одного размера — согласование, выбор первого запрещён;
//        створки: худшая полоса при каждой навеске, затем сравнение навесок;
//   №2 — свой стул: явная привязка (chair_position.chair) или однозначная
//        геометрия; стул у двух столов — unknown с запросом привязки;
//   №3 — пустой open_doors снова допустим (явное «без открытых створок»);
//   №4 — врезка: выбор по связи или явной привязке, отметка чужого стояка
//        не решает; нет связи и одна отметка из двух стояков — unknown.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { auditLayout, type AuditInput, type AuditReport, type AuditResult, type ScenarioProfile, type SurveyEntry, type SurveyRecord } from "../../src/audit/index.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import type { Model } from "../../src/model/types.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json");
const envelope = (): { model: Model } => JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: Model };

function model(patch: (m: Model) => void): Model {
  const m = envelope().model;
  patch(m);
  return m;
}

function survey(entries: SurveyEntry[] = [], extra: Partial<SurveyRecord> = {}): SurveyRecord {
  return { id: "survey-461", entries, ...extra };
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

const cp = (id: string, offset: number, extra: { chair?: string } = {}): SurveyEntry => ({
  kind: "chair_position", id, source: "замер", date: "2026-11-20", element: "tbl1",
  side: "y+", offset_mm: offset, seat_width_mm: 400, ...extra,
});

const CAB1 = model((mm) => {
  (mm.items as Record<string, unknown>)["cab1"] = { id: "cab1", name: "cabinet", pc: { x: 280, y: 200 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
});

// ---------------------------------------------------------------- №1

test("461 №1: две записи положения стула — учитываются обе (худший просвет), порядок не важен", () => {
  // стол 1100 мм, шкаф у свободного конца (lat 600…1000): полоса в центре —
  // pass 600 мм, полоса у конца — conflict 50 мм; худший — 50 мм
  const a = find(run(survey([cp("cp1", 0), cp("cp2", 450)]), [ONE], CAB1), CHAIR, "one");
  assert.equal(a.status, "conflict");
  assert.deepEqual(a.fact, { value: 50, unit: "mm" });
  assert.ok(a.objects.includes("cab1"));
  for (const id of ["cp1", "cp2"]) assert.ok(a.sources.includes(`survey:${id}`), `нет источника ${id}`);
  const b = find(run(survey([cp("cp2", 450), cp("cp1", 0)]), [ONE], CAB1), CHAIR, "one");
  assert.deepEqual(b, a, "результат зависит от порядка записей");
});

test("461 №1: пересекающиеся полосы одного стула — конфликт данных, unknown, расчёта нет", () => {
  const sc: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, open_doors: ["frg1"] } };
  const s = survey([cp("cp1", 0), cp("cp2", 100), { kind: "door_swing", id: "d-frg", source: "паспорт", date: "2026-11-20", element: "frg1", front: "y-", swing: "drop", leaf_mm: 600 }]);
  const rep = run(s, [sc], CAB1);
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "unknown");
  assert.match(chair.needs.join(" "), /cp1/);
  assert.match(chair.needs.join(" "), /cp2/);
  assert.match(chair.needs.join(" "), /взаимоисключающие/);
  const door = find(rep, DOOR_FRG, "one");
  assert.equal(door.status, "unknown");
  assert.deepEqual(door.needs, chair.needs);
  assert.equal(chair.fact, null, "факт по взаимоисключающим обмерам не выдаётся");
});

test("461 №1: два чистовых обмера глубины — согласование записей, выбор первой запрещён", () => {
  const dim = (id: string, value: number): SurveyEntry => ({ kind: "dimension", id, source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "depth", value_mm: value, state: "finish" });
  const tol: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, dimension_tolerance_mm: 5 } };
  // записи расходятся между собой сильнее допуска — контур не подтверждён
  const contra = find(run(survey([dim("m-d1", 700), dim("m-d2", 900)]), [tol]), CHAIR, "one");
  assert.equal(contra.status, "unknown");
  assert.match(contra.explanation, /противоречат друг другу/);
  assert.match(contra.needs.join(" "), /m-d1.*m-d2|согласовать/);
  for (const id of ["m-d1", "m-d2"]) assert.ok(contra.sources.includes(`survey:${id}`));
  // записи согласуются и с моделью — обычный расчёт
  assert.equal(find(run(survey([dim("m-d1", 700), dim("m-d2", 702)]), [tol]), CHAIR, "one").status, "pass");
  // согласуются между собой, но противоречат модели — unknown с сохранённой модельной оценкой
  const off = find(run(survey([dim("m-d1", 900), dim("m-d2", 902)]), [tol]), CHAIR, "one");
  assert.equal(off.status, "unknown");
  assert.deepEqual(off.fact, { value: 600, unit: "mm" });
  assert.match(off.explanation, /противоречит модели 700 мм/);
});

test("461 №1: створка при известной навеске и двух полосах — конфликт по худшей, без запроса навески", () => {
  // распашная створка 350 мм при навеске min достаёт только до полосы в центре,
  // полоса у свободного конца свободна; худшая полоса — конфликт
  const door: SurveyEntry = { kind: "door_swing", id: "d-frg", source: "паспорт", date: "2026-11-20", element: "frg1", front: "y-", swing: "hinged", leaf_mm: 350, open_angle_deg: 90, hinge: "min" };
  const rep = run(survey([cp("cp1", 0), cp("cp2", 450), door]), [ONE], CAB1);
  const row = find(rep, DOOR_FRG, "one");
  assert.equal(row.status, "conflict", `статус ${row.status}: ${row.explanation}`);
  assert.ok(row.fact && row.fact.value < 550, `факт ${row.fact?.value}`);
  assert.ok(row.needs.every((n) => !/навеск/.test(n)), "запрос навески при известной навеске");
  // навеска не задана: худшая полоса при каждом варианте, затем сравнение
  const noHinge: SurveyEntry = { ...door, hinge: undefined };
  const rep2 = run(survey([cp("cp1", 0), cp("cp2", 450), noHinge]), [ONE], CAB1);
  const row2 = find(rep2, DOOR_FRG, "one");
  assert.equal(row2.status, "conflict", `статус ${row2.status}: ${row2.explanation}`);
  assert.match(row2.explanation, /оба варианта/);
});

// ---------------------------------------------------------------- №2

test("461 №2: второй стул у стола остаётся препятствием и ограничивает проход до 0 мм", () => {
  // chr2 ниже по стороне y+: контур не пересекает стол — «чужой», не исключается
  const m = model((mm) => {
    (mm.items as Record<string, unknown>)["chr2"] = { id: "chr2", name: "chair", pc: { x: 200, y: 184 }, angle: 0, width: 45, height: 45, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });
  const rep = run(survey([cp("cp1", 0)]), [ONE], m);
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "conflict");
  assert.deepEqual(chair.fact, { value: 0, unit: "mm" });
  assert.ok(chair.objects.includes("chr2"), `в объектах нет chr2: ${chair.objects.join(", ")}`);
  assert.ok(!rep.results.some((r) => r.key.includes("chair_binding")));
});

test("461 №2: стул у двух столов без явной привязки — unknown с запросом, из препятствий не исключён", () => {
  const m = model((mm) => {
    (mm.items as Record<string, unknown>)["tbl2"] = { id: "tbl2", name: "dining_table", pc: { x: 200, y: 205 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });
  const rep = run(survey(), [ONE], m);
  const binding = find(rep, "kitchen.passage.tbl1.chair_binding.chr1", null);
  assert.equal(binding.status, "unknown");
  assert.match(binding.needs.join(" "), /chair_position/);
  assert.match(binding.explanation, /tbl1.*tbl2|tbl2.*tbl1/);
  assert.ok(binding.objects.includes("chr1") && binding.objects.includes("tbl1"));
  // стул не исключён из препятствий — худший случай: просвет 0, а не 100 мм
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "conflict");
  assert.deepEqual(chair.fact, { value: 0, unit: "mm" });
  assert.ok(chair.objects.includes("chr1"));
  // явная привязка снимает неоднозначность (глубже — тест 458 №2)
  const bound = survey([{ kind: "chair_position", id: "cp-chr1", source: "замер", date: "2026-11-20", element: "tbl1", chair: "chr1", side: "y+", offset_mm: 0, seat_width_mm: 400 }]);
  const rep2 = run(bound, [ONE], m);
  assert.ok(!rep2.results.some((r) => r.key.includes("chair_binding")));
  assert.deepEqual(find(rep2, CHAIR, "one").fact, { value: 100, unit: "mm" });
});

// ---------------------------------------------------------------- №3

test("461 №3: пустой open_doors — явное «без открытых створок», расчёт ведётся, створки не применимы", () => {
  const closed: ScenarioProfile = { id: "closed", label: "створки закрыты", kitchen: { ...ONE.kitchen!, open_doors: [] } };
  const rep = run(survey(), [closed]);
  assert.equal(find(rep, CHAIR, "closed").status, "pass", "расчёт прохода по стулу выполняется");
  const doors = find(rep, "kitchen.passage.tbl1.y+.doors", "closed");
  assert.equal(doors.status, "not_applicable");
  assert.ok(!rep.results.some((r) => r.scenario === "closed" && r.key.endsWith(".door.frg1")));
  // не-массив и пустой элемент по-прежнему ошибка с путём поля
  assert.throws(() => run(survey(), [{ ...closed, kitchen: { ...ONE.kitchen!, open_doors: "frg1" as unknown as string[] } }]), /open_doors/);
  assert.throws(() => run(survey(), [{ ...closed, kitchen: { ...ONE.kitchen!, open_doors: [""] } }]), /open_doors\[0\]/);
});

// ---------------------------------------------------------------- №4

const BATH_SURVEY = (opts: { riser?: string; withDc1Mark?: boolean } = {}): SurveyEntry[] => [
  { kind: "elevation", id: "e-out", source: "паспорт", date: "2026-11-20", element: "snk1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
  ...(opts.withDc1Mark === false ? [] : [{ kind: "elevation", id: "e-in1", source: "замер", date: "2026-11-20", element: "dc1", role: "inlet", value_mm: 100, datum: "плита", state: "rough" } as SurveyEntry]),
  { kind: "elevation", id: "e-in2", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 300, datum: "плита", state: "rough" },
  { kind: "route_length", id: "r-snk", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", ...(opts.riser !== undefined ? { riser: opts.riser } : {}) },
  { kind: "engineer_param", id: "p-snk", source: "инженер ВК", date: "2026-11-21", element: "snk1", slope: 0.02, document: "схема ВК" },
];

const TWO_RISERS = model((mm) => {
  (mm.items as Record<string, unknown>)["dc2"] = { id: "dc2", name: "drainage_column", pc: { x: 450, y: 180 }, angle: 0, width: 15, height: 15, self_height: 80, plan: { furniture: 1 }, id_room: "bath" };
});

const GRAVITY_SNK = "bathroom.bath.gravity.snk1";
const GRAVITY_WC = "bathroom.bath.gravity.wc1";

test("461 №4: два стояка, отметка у одного, связи нет — unknown с запросом ID, не конфликт", () => {
  // e-in1 убрана: у раковины нет привязки к dc2, единственная отметка (dc2,
  // 300 мм) не даёт выбирать врезку — раньше отсюда выходил conflict −120 мм
  const s = survey(BATH_SURVEY({ withDc1Mark: false }));
  const row = find(run(s, [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(row.status, "unknown");
  assert.equal(row.fact, null, "перепад по чужой врезке не вычисляется");
  assert.match(row.needs.join(" "), /врезка неоднозначна/);
  assert.match(row.needs.join(" "), /route_length\.riser/);
  assert.match(row.needs.join(" "), /dc2/, "в запросе назван стояк с отметкой");
  // явная привязка решает: врезка dc2 → конфликт −120 мм
  const linked = find(run(survey(BATH_SURVEY({ riser: "dc2", withDc1Mark: false })), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(linked.status, "conflict");
  assert.deepEqual(linked.fact, { value: -120, unit: "mm" });
});

test("461 №4: связь по трубе выбирает стояк, отметки чужих стояков не подставляются", () => {
  // унитаз связан трубой с dc1; отметки на dc1 нет, есть только у dc2 —
  // врезка dc2 не подставляется, запрашивается отметка именно dc1
  const wc: SurveyEntry[] = [
    { kind: "elevation", id: "e-out-wc", source: "паспорт унитаза", date: "2026-11-20", element: "wc1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
    { kind: "elevation", id: "e-in2", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 300, datum: "плита", state: "rough" },
    { kind: "route_length", id: "r-wc", source: "замер по трассе", date: "2026-11-20", element: "wc1", value_mm: 1500, state: "rough" },
    { kind: "engineer_param", id: "p-wc", source: "инженер ВК", date: "2026-11-21", element: "wc1", slope: 0.02, document: "схема ВК" },
  ];
  const row = find(run(survey(wc), [ONE], TWO_RISERS), GRAVITY_WC, null);
  assert.equal(row.status, "unknown");
  assert.match(row.needs.join(" "), /врезки в стояк dc1/);
  assert.ok(!row.needs.join(" ").match(/300/), "значение чужой отметки не использовано");
  assert.ok(row.objects.includes("dc1") && !row.objects.includes("dc2"));
  // единственный стояк в помещении выбирается и без трубы (прежнее поведение)
  const only = find(run(survey(BATH_SURVEY().filter((e) => e.element !== "dc2")), [ONE]), GRAVITY_SNK, null);
  assert.match(only.explanation, /не допуск к монтажу/);
  assert.ok(only.objects.includes("dc1"));
});

// ---------------------------------------------------------------- №3 через MCP

type ToolCallResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

function parsedTool(r: ToolCallResult): unknown {
  const first = r.content?.find((c) => "text" in c);
  assert.ok(first && typeof first.text === "string", "ответ без text content");
  return JSON.parse(first.text) as unknown;
}

async function mcpClient(): Promise<Client> {
  const ctx = new ServerContext({ offlineFixture: join(import.meta.dirname, "..", "fixtures", "anon-rect-4000x3000.json") });
  const server = buildServer(ctx);
  const client = new Client({ name: "461-audit-mcp", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

test("461 №3: open_doors: [] через MCP — вызов успешен, створки not_applicable", async () => {
  const client = await mcpClient();
  try {
    const closed: ScenarioProfile = { id: "closed", label: "створки закрыты", kitchen: { ...ONE.kitchen!, open_doors: [] } };
    const call = (await client.callTool({
      name: "audit_layout",
      arguments: { model: envelope(), survey: survey(), scenarios: [closed] },
    })) as ToolCallResult;
    assert.equal(call.isError, undefined, `ошибка MCP: ${JSON.stringify(call.content)}`);
    const rep = parsedTool(call) as AuditReport;
    const doors = rep.results.find((r) => r.key === "kitchen.passage.tbl1.y+.doors" && r.scenario === "closed");
    assert.ok(doors, "нет строки створок");
    assert.equal(doors.status, "not_applicable");
    assert.ok(rep.results.some((r) => r.key === CHAIR && r.scenario === "closed"));
  } finally {
    await client.close();
  }
});
