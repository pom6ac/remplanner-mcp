// Этап 465: финальный фикс по третьему ревью 464 (major A–D).
// Офлайн: синтетическая фикстура 451 и модели, собранные в тесте.
//   A — сторона стула по положению относительно грани стола; пустой результат
//       фильтра — задокументированная полоса всей грани, никогда исключение;
//   B — каждая запись chair_position сопоставляется конкретному стулу,
//       остальные стулья стороны дают модельные полосы; неоднозначное
//       сопоставление — unknown с запросом;
//   C — стояки-кандидаты врезки по всей модели (связь по трубе важнее
//       комнаты); противоречащие записи трассы и несогласованные отметки
//       одной врезки — unknown, порядок записей вывод не определяет;
//   D — исход каждой полосы сохраняется: известный конфликт ниже минимума —
//       conflict, иначе открытая полоса — unknown, pass — только все
//       подтверждены; порядок полос вывод не определяет.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditLayout, type AuditInput, type AuditReport, type AuditResult, type ScenarioProfile, type SurveyEntry, type SurveyRecord } from "../../src/audit/index.ts";
import type { Model } from "../../src/model/types.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json");
const envelope = (): { model: Model } => JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: Model };

function model(patch: (m: Model) => void): Model {
  const m = envelope().model;
  patch(m);
  return m;
}

function survey(entries: SurveyEntry[] = [], extra: Partial<SurveyRecord> = {}): SurveyRecord {
  return { id: "survey-465", entries, ...extra };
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

const chairKey = (side: string): string => `kitchen.passage.tbl1.${side}.chair`;
const doorKey = (side: string, app: string): string => `kitchen.passage.tbl1.${side}.door.${app}`;

const cp = (id: string, offset: number, extra: { chair?: string } = {}): SurveyEntry => ({
  kind: "chair_position", id, source: "замер", date: "2026-11-20", element: "tbl1",
  side: "y+", offset_mm: offset, seat_width_mm: 400, ...extra,
});

const CAB1 = model((mm) => {
  (mm.items as Record<string, unknown>)["cab1"] = { id: "cab1", name: "cabinet", pc: { x: 280, y: 200 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
});

/** Шкаф у свободного конца + второй стул на 450 мм от центра стороны y+. */
const CAB1_CHR2 = model((mm) => {
  (mm.items as Record<string, unknown>)["cab1"] = { id: "cab1", name: "cabinet", pc: { x: 280, y: 200 }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  (mm.items as Record<string, unknown>)["chr2"] = { id: "chr2", name: "chair", pc: { x: 245, y: 165 }, angle: 0, width: 45, height: 45, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
});

// ---------------------------------------------------------------- A

test("465 A: сторона без стульев и без записей — полоса всей грани, расчёт не падает (противоположная сторона)", () => {
  // профиль запрашивает y−, единственный стул стоит у y+; известная створка —
  // раньше чтение worstBand!.clearance у null прерывало весь вызов аудита
  const door: SurveyEntry = { kind: "door_swing", id: "d-frg", source: "паспорт", date: "2026-11-20", element: "frg1", front: "y-", swing: "drop", leaf_mm: 600 };
  const sc: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, chair_sides: ["y-"] } };
  const rep = run(survey([door]), [sc]);
  const chair = find(rep, chairKey("y-"), "one");
  assert.equal(chair.status, "conflict", `статус ${chair.status}: ${chair.explanation}`);
  assert.deepEqual(chair.fact, { value: 400, unit: "mm" }, "просвет до стены за спиной стула");
  assert.match(chair.explanation, /вся грань стола/);
  const frg = find(rep, doorKey("y-", "frg1"), "one");
  assert.equal(frg.status, "conflict");
  assert.deepEqual(frg.fact, { value: 400, unit: "mm" });
});

test("465 A: соседняя сторона x+ с известной створкой — расчёт выполняется, исключения нет", () => {
  const door: SurveyEntry = { kind: "door_swing", id: "d-pmm", source: "паспорт", date: "2026-11-20", element: "pmm1", front: "y-", swing: "drop", leaf_mm: 550 };
  const sc: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, chair_sides: ["x+"] } };
  const rep = run(survey([door]), [sc]);
  const chair = find(rep, chairKey("x+"), "one");
  assert.equal(chair.status, "pass", `статус ${chair.status}: ${chair.explanation}`);
  assert.deepEqual(chair.fact, { value: 1100, unit: "mm" });
  assert.match(chair.explanation, /вся грань стола/);
});

test("465 A: стул у торца со смещением 1 мм по y не относится к двум сторонам", () => {
  // chr3 у середины правого торца, центр на 1 мм выше центра стола:
  // по знаку координаты от центра он попадал и в y+, и в x+
  const m = model((mm) => {
    delete (mm.items as Record<string, unknown>)["chr1"];
    (mm.items as Record<string, unknown>)["chr3"] = { id: "chr3", name: "chair", pc: { x: 260, y: 110.1 }, angle: 0, width: 45, height: 45, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });
  const sc: ScenarioProfile = { ...ONE, kitchen: { ...ONE.kitchen!, chair_sides: ["y+", "x+"] } };
  const rep = run(survey(), [sc], m);
  const yp = find(rep, chairKey("y+"), "one");
  assert.match(yp.explanation, /вся грань стола/, "стул не за гранью y+ — полоса всей грани");
  assert.ok(!yp.explanation.includes("chr3"), "стул у торца не должен попадать в сторону y+");
  const xp = find(rep, chairKey("x+"), "one");
  assert.match(xp.explanation, /стул chr3 \(модель\)/);
  assert.ok(!xp.explanation.includes("chr1"));
});

// ---------------------------------------------------------------- B

test("465 B: явный chair + второй стул модели со смещением 450 мм — конфликт 50 мм", () => {
  // обмер центрального стула (chr1, смещение 0), второй стул chr2 на 450 мм:
  // его модельная полоса 225…675 мм достаёт шкафа (600…1000) — 50 мм
  const rep = run(survey([cp("cp1", 0, { chair: "chr1" })]), [ONE], CAB1_CHR2);
  const chair = find(rep, chairKey("y+"), "one");
  assert.equal(chair.status, "conflict", `статус ${chair.status}: ${chair.explanation}`);
  assert.deepEqual(chair.fact, { value: 50, unit: "mm" });
  assert.match(chair.explanation, /стул chr2 \(модель\)/);
  assert.ok(chair.sources.includes("survey:cp1"));
  // обе записи с явной привязкой — обе полосы из обмера, тот же конфликт
  const rep2 = run(survey([cp("cp1", 0, { chair: "chr1" }), cp("cp2", 450, { chair: "chr2" })]), [ONE], CAB1_CHR2);
  const both = find(rep2, chairKey("y+"), "one");
  assert.equal(both.status, "conflict");
  assert.deepEqual(both.fact, { value: 50, unit: "mm" });
  for (const id of ["cp1", "cp2"]) assert.ok(both.sources.includes(`survey:${id}`));
});

test("465 B: запись без привязки при двух стульях стороны — unknown с запросом сопоставления", () => {
  const rep = run(survey([cp("cp1", 0)]), [ONE], CAB1_CHR2);
  const chair = find(rep, chairKey("y+"), "one");
  assert.equal(chair.status, "unknown");
  assert.equal(chair.fact, null, "расчёт по несопоставленным записям не выполняется");
  assert.match(chair.needs.join(" "), /cp1/);
  assert.match(chair.needs.join(" "), /chair/);
  assert.match(chair.needs.join(" "), /chr1.*chr2|chr2.*chr1/);
  // одна запись без привязки при одном стуле — сопоставление однозначно (461 №1)
  const single = run(survey([cp("cp1", 0), cp("cp2", 450)]), [ONE], CAB1);
  assert.equal(find(single, chairKey("y+"), "one").status, "conflict");
});

// ---------------------------------------------------------------- C

const BATH_SURVEY = (extra: SurveyEntry[] = []): SurveyEntry[] => [
  { kind: "elevation", id: "e-out", source: "паспорт", date: "2026-11-20", element: "snk1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
  { kind: "elevation", id: "e-out-wc", source: "паспорт унитаза", date: "2026-11-20", element: "wc1", role: "outlet", value_mm: 180, datum: "плита", state: "finish" },
  { kind: "elevation", id: "e-in1", source: "замер", date: "2026-11-20", element: "dc1", role: "inlet", value_mm: 100, datum: "плита", state: "rough" },
  { kind: "elevation", id: "e-in2", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 300, datum: "плита", state: "rough" },
  { kind: "route_length", id: "r-snk", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough" },
  { kind: "route_length", id: "r-wc", source: "замер по трассе", date: "2026-11-20", element: "wc1", value_mm: 1500, state: "rough" },
  { kind: "engineer_param", id: "p-snk", source: "инженер ВК", date: "2026-11-21", element: "snk1", slope: 0.02, document: "схема ВК" },
  { kind: "engineer_param", id: "p-wc", source: "инженер ВК", date: "2026-11-21", element: "wc1", slope: 0.02, document: "схема ВК" },
  ...extra,
];

const TWO_RISERS = model((mm) => {
  (mm.items as Record<string, unknown>)["dc2"] = { id: "dc2", name: "drainage_column", pc: { x: 450, y: 180 }, angle: 0, width: 15, height: 15, self_height: 80, plan: { furniture: 1 }, id_room: "bath" };
});

const GRAVITY_SNK = "bathroom.bath.gravity.snk1";
const GRAVITY_WC = "bathroom.bath.gravity.wc1";

test("465 C: связь по трубе ведёт к стояку за границей помещения — врезка не «чужая»", () => {
  // dc1 вынесен из полигона санузла и привязан к другой комнате, труба
  // wc1 → dc1 сохранена: раньше linked был пуст, единственный местный dc2
  // подставлялся и давал conflict −120 мм
  const moved = model((mm) => {
    (mm.items as Record<string, Record<string, unknown>>)["dc1"]!["pc"] = { x: 620, y: 100 };
    (mm.items as Record<string, Record<string, unknown>>)["dc1"]!["id_room"] = "kit";
    (mm.items as Record<string, unknown>)["dc2"] = { id: "dc2", name: "drainage_column", pc: { x: 450, y: 180 }, angle: 0, width: 15, height: 15, self_height: 80, plan: { furniture: 1 }, id_room: "bath" };
  });
  const rep = run(survey(BATH_SURVEY()), [ONE], moved);
  const wc = find(rep, GRAVITY_WC, null);
  assert.equal(wc.status, "unknown", `статус ${wc.status}: ${wc.explanation}`);
  assert.deepEqual(wc.fact, { value: 80, unit: "mm" }, "перепад по связанному стояку dc1, не −120 по чужому");
  assert.ok(wc.objects.includes("dc1"), `объекты: ${wc.objects.join(", ")}`);
  assert.ok(!wc.objects.includes("dc2"));
  assert.match(wc.needs.join(" "), /профиль отвода/);
  assert.ok(!wc.needs.join(" ").match(/врезка/), "врезка определена связью, запроса нет");
  // местный fallback для прибора без трубы: единственный стояк комнаты dc2
  const snk = find(rep, GRAVITY_SNK, null);
  assert.equal(snk.status, "conflict");
  assert.deepEqual(snk.fact, { value: -120, unit: "mm" });
});

test("465 C: две записи route_length с разными врезками — unknown при любом порядке", () => {
  const routes: SurveyEntry[] = [
    { kind: "route_length", id: "r-a", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", riser: "dc1" },
    { kind: "route_length", id: "r-b", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", riser: "dc2" },
  ];
  const a = find(run(survey([...BATH_SURVEY([routes[0]!]), routes[1]!]), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(a.status, "unknown");
  assert.equal(a.fact, null, "перепад по противоречащим трассам не вычисляется");
  assert.match(a.needs.join(" "), /противоречат друг другу/);
  assert.match(a.needs.join(" "), /r-a/);
  assert.match(a.needs.join(" "), /r-b/);
  const b = find(run(survey([...BATH_SURVEY([routes[1]!]), routes[0]!]), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.deepEqual(b.needs, a.needs, "вывод зависит от порядка записей");
  // одинаковая врезка, разные длины — тоже противоречие
  const lens: SurveyEntry[] = [
    { kind: "route_length", id: "r-a", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", riser: "dc2" },
    { kind: "route_length", id: "r-b", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1700, state: "rough", riser: "dc2" },
  ];
  const c = find(run(survey([...BATH_SURVEY(), ...lens]), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(c.status, "unknown");
  assert.match(c.needs.join(" "), /противоречат друг другу/);
});

test("465 C: две несогласованные отметки одной врезки — unknown, не первая запись", () => {
  const marks: SurveyEntry[] = [
    { kind: "elevation", id: "e-in2a", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 300, datum: "плита", state: "rough" },
    { kind: "elevation", id: "e-in2b", source: "замер", date: "2026-11-20", element: "dc2", role: "inlet", value_mm: 250, datum: "плита", state: "rough" },
  ];
  const route: SurveyEntry = { kind: "route_length", id: "r-snk", source: "замер по трассе", date: "2026-11-20", element: "snk1", value_mm: 1500, state: "rough", riser: "dc2" };
  const base = BATH_SURVEY().filter((e) => e.id !== "e-in2" && e.id !== "r-snk" && e.element === "snk1");
  const a = find(run(survey([...base, ...marks, route]), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.equal(a.status, "unknown");
  assert.equal(a.fact, null, "перепад по несогласованным отметкам не вычисляется");
  assert.match(a.needs.join(" "), /отметки врезки стояка dc2 противоречат/);
  assert.match(a.needs.join(" "), /e-in2a/);
  assert.match(a.needs.join(" "), /e-in2b/);
  const b = find(run(survey([...base, marks[1]!, marks[0]!, route]), [ONE], TWO_RISERS), GRAVITY_SNK, null);
  assert.deepEqual(b.needs, a.needs, "вывод зависит от порядка записей");
});

// ---------------------------------------------------------------- D

/** Модель с открытым контуром в направлении y+ (стена демонтирована, техника убрана). */
const D_MODEL = (boxY: number, withPmm: boolean): Model =>
  model((mm) => {
    (mm.walls as Record<string, Record<string, unknown>>)["wk3"]!["demount"] = 1;
    delete (mm.items as Record<string, unknown>)["frg1"];
    if (!withPmm) delete (mm.items as Record<string, unknown>)["pmm1"];
    (mm.items as Record<string, unknown>)["box1"] = { id: "box1", name: "cabinet", pc: { x: 200, y: boxY }, angle: 0, width: 40, height: 40, self_height: 80, plan: { furniture: 1 }, id_room: "kit" };
  });

const TWO_BANDS = (): SurveyEntry[] => [cp("cp1", 0), cp("cp2", 450)];

test("465 D: полоса с просветом 600 и открытая полоса — unknown, не pass (как в ревью)", () => {
  // предмет даёт 600 мм (≥ минимума 550) в первой полосе, у второй полосы
  // препятствий и границы помещения нет: раньше худший по известным = pass
  for (const entries of [TWO_BANDS(), [...TWO_BANDS()].reverse()]) {
    const rep = run(survey(entries), [ONE], D_MODEL(255, false));
    const chair = find(rep, chairKey("y+"), "one");
    assert.equal(chair.status, "unknown", `статус ${chair.status}: ${chair.explanation}`);
    assert.equal(chair.fact, null);
    assert.match(chair.needs.join(" "), /контур кухни/);
    assert.match(chair.explanation, /не замкнут/);
  }
});

test("465 D: доказанный конфликт 50 мм в одной полосе и открытая другая — conflict, не unknown", () => {
  for (const entries of [TWO_BANDS(), [...TWO_BANDS()].reverse()]) {
    const rep = run(survey(entries), [ONE], D_MODEL(200, false));
    const chair = find(rep, chairKey("y+"), "one");
    assert.equal(chair.status, "conflict", `статус ${chair.status}: ${chair.explanation}`);
    assert.deepEqual(chair.fact, { value: 50, unit: "mm" });
    assert.match(chair.explanation, /стул|положение/);
  }
});

test("465 D: открытая створка — конфликт в полосе не стирается открытой полосой (известная створка)", () => {
  const door: SurveyEntry = { kind: "door_swing", id: "d-pmm", source: "паспорт", date: "2026-11-20", element: "pmm1", front: "y-", swing: "drop", leaf_mm: 550 };
  for (const entries of [TWO_BANDS(), [...TWO_BANDS()].reverse()]) {
    const rep = run(survey([door, ...entries]), [ONE], D_MODEL(255, true));
    const row = find(rep, doorKey("y+", "pmm1"), "one");
    assert.equal(row.status, "conflict", `статус ${row.status}: ${row.explanation}`);
    assert.deepEqual(row.fact, { value: 50, unit: "mm" }, "зона откидной створки оставляет 50 мм в первой полосе");
    assert.ok(!row.needs.join(" ").match(/контур/), "доказанный конфликт не заменяется запросом контура");
  }
});

test("465 D: все полосы подтверждены выше минимума — pass", () => {
  // обе полосы ограничены техникой на 600 мм ≥ 550
  const rep = run(survey(TWO_BANDS()), [ONE]);
  const chair = find(rep, chairKey("y+"), "one");
  assert.equal(chair.status, "pass", `статус ${chair.status}: ${chair.explanation}`);
  assert.deepEqual(chair.fact, { value: 600, unit: "mm" });
});
