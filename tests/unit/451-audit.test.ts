// Этап 451 (P0): аудит планировки только для чтения — кухня и санузел.
// Офлайн: синтетическая фикстура tests/fixtures/audit-synthetic-kitchen-bath.json
// (см), записи обмеров и профили сценариев — в тесте (мм). Пункты приёмки:
// (а) единицы см↔мм, (б) достаточный проход и конфликт с зоной открывания,
// (в) неизвестная створка без ложного pass, (г) труба без отметок → unknown,
// (д) два сценария различимы, исходная модель не мутирует.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditLayout, renderAuditMarkdown, SKILL_STATUS, type AuditReport, type AuditResult, type ScenarioProfile, type SurveyEntry, type SurveyRecord } from "../../src/audit/index.ts";
import { modelFromPlan } from "../../scripts/audit-layout.ts";
import type { Model } from "../../src/model/types.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "audit-synthetic-kitchen-bath.json");
const envelope = (): { model: Model } => JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: Model };

const FRIDGE_DOOR: SurveyEntry = { kind: "door_swing", id: "d-frg", source: "паспорт холодильника", date: "2026-11-20", element: "frg1", front: "y-", swing: "hinged", leaf_mm: 600, open_angle_deg: 90 };
const PMM_DOOR: SurveyEntry = { kind: "door_swing", id: "d-pmm", source: "паспорт ПММ", date: "2026-11-20", element: "pmm1", front: "y-", swing: "drop", leaf_mm: 550 };

function survey(entries: SurveyEntry[] = [FRIDGE_DOOR, PMM_DOOR], extra: Partial<SurveyRecord> = {}): SurveyRecord {
  return { id: "survey-test", entries, ...extra };
}

// Пороги — входные параметры теста, не нормы.
const ONE: ScenarioProfile = { id: "one", label: "один жилец", basis: "тестовые пороги", kitchen: { min_passage_mm: 550, chair_pullout_mm: 300, chair_sides: ["y+"] } };
const PAIR: ScenarioProfile = { id: "pair", label: "пара", basis: "тестовые пороги", kitchen: { min_passage_mm: 900, chair_pullout_mm: 300, chair_sides: ["y+"] } };

function run(s: SurveyRecord = survey(), scenarios: ScenarioProfile[] = [ONE, PAIR], model: unknown = envelope().model): AuditReport {
  return auditLayout({ model, survey: s, scenarios });
}

function find(rep: AuditReport, key: string, scenario: string | null): AuditResult {
  const r = rep.results.find((x) => x.key === key && x.scenario === scenario);
  assert.ok(r, `нет результата ${key} / ${scenario}; есть: ${rep.results.map((x) => `${x.key}/${x.scenario}`).join(", ")}`);
  return r;
}

const CHAIR = "kitchen.passage.tbl1.y+.chair";
const DOOR_FRG = "kitchen.passage.tbl1.y+.door.frg1";
const DOOR_PMM = "kitchen.passage.tbl1.y+.door.pmm1";
const GRAVITY_WC = "bathroom.bath.gravity.wc1";

test("451 (а): единицы — модель в см, отчёт в мм (стол 110×70 см → 1100×700 мм)", () => {
  const rep = run(survey([FRIDGE_DOOR, PMM_DOOR, { kind: "dimension", id: "m-w", source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "width", value_mm: 1100, state: "finish" }], { tolerance_mm: 5 }));
  assert.deepEqual(rep.units, { model: "cm", report: "mm" });
  const table = rep.inventory.find((i) => i.site_id === "tbl1");
  assert.ok(table);
  assert.equal(table.role, "table");
  assert.equal(table.width_mm, 1100);
  assert.equal(table.depth_mm, 700);
  assert.equal(table.x_mm, 2000);
  // обмер в мм сверяется с модельным размером в мм без пересчёта
  const w = find(rep, "manual.dimension.tbl1.width", null);
  assert.equal(w.status, "pass");
  assert.deepEqual(w.fact, { value: 0, unit: "mm" });
  // глубина не замерена — модельный размер не подтверждён
  const d = find(rep, "manual.dimension.tbl1.depth", null);
  assert.equal(d.status, "unknown");
  assert.match(d.needs.join(" "), /замерить глубину/);
  // ошибка единиц (обмер в см) видна как расхождение, а не как совпадение
  const wrong = run(survey([{ kind: "dimension", id: "m-cm", source: "рулетка", date: "2026-11-20", element: "tbl1", quantity: "width", value_mm: 110, state: "finish" }], { tolerance_mm: 5 }));
  assert.equal(find(wrong, "manual.dimension.tbl1.width", null).status, "conflict");
  // просвет считается в мм: 2350 (фронт техники) − 1450 (край стола) − 300 (стул) = 600 мм
  assert.deepEqual(find(rep, CHAIR, "one").fact, { value: 600, unit: "mm" });
});

test("451 (а): .plan через схему импорта даёт тот же результат, что объект модели", () => {
  const fromPlan = modelFromPlan(envelope());
  const a = run(survey(), [ONE, PAIR], fromPlan);
  const b = run();
  assert.deepEqual(a.results, b.results);
});

test("451 (б): проход за стулом достаточен, открытая створка даёт конфликт", () => {
  const rep = run();
  const chair = find(rep, CHAIR, "one");
  assert.equal(chair.status, "pass");
  assert.equal(chair.skill_status, "прошло");
  assert.deepEqual(chair.criterion, { op: ">=", value: 550, unit: "mm" });
  assert.equal(chair.section, "geometry");
  assert.ok(chair.objects.includes("tbl1"));
  assert.ok(chair.sources.includes("model") && chair.sources.includes("profile:one"));

  const frg = find(rep, DOOR_FRG, "one");
  assert.equal(frg.status, "conflict");
  assert.equal(frg.skill_status, "нарушение");
  assert.deepEqual(frg.fact, { value: 0, unit: "mm" });
  assert.ok(frg.sources.includes("survey:d-frg"));
  const pmm = find(rep, DOOR_PMM, "one");
  assert.equal(pmm.status, "conflict");
  assert.deepEqual(pmm.fact, { value: 50, unit: "mm" });
});

test("451 (б): проверка не зависит от поворота плана (план повёрнут на 90°)", () => {
  const m = envelope().model;
  const rot = (p: { x: number; y: number }): void => {
    const x = p.x;
    p.x = -p.y;
    p.y = x;
  };
  for (const w of Object.values(m.walls)) {
    rot(w.p1);
    rot(w.p2);
  }
  for (const it of Object.values(m.items)) {
    rot(it.pc);
    it.angle = (it.angle ?? 0) + 90;
  }
  for (const p of Object.values(m.pipes ?? {})) for (const v of p.vertexes) rot(v.point);
  const rep = run(survey(), [ONE, PAIR], m);
  assert.equal(find(rep, CHAIR, "one").status, "pass");
  assert.deepEqual(find(rep, CHAIR, "one").fact, { value: 600, unit: "mm" });
  assert.equal(find(rep, DOOR_FRG, "one").status, "conflict");
  assert.deepEqual(find(rep, DOOR_PMM, "one").fact, { value: 50, unit: "mm" });
});

test("451 (в): неизвестная створка — unknown с перечнем замеров, ложного pass нет", () => {
  const rep = run(survey([FRIDGE_DOOR]));
  const pmm = find(rep, DOOR_PMM, "one");
  assert.equal(pmm.status, "unknown");
  assert.equal(pmm.skill_status, "нет данных");
  assert.equal(pmm.fact, null);
  assert.match(pmm.needs.join(" "), /pmm1/);
  assert.match(pmm.needs.join(" "), /ширина полотна/);
  // без угла открывания распашной створки — тоже unknown
  const noAngle = run(survey([{ ...FRIDGE_DOOR, open_angle_deg: undefined } as SurveyEntry, PMM_DOOR]));
  assert.equal(find(noAngle, DOOR_FRG, "one").status, "unknown");
  // сторона навески не задана: варианты дают 0 и 2 мм; при пороге 1 мм один проходит, другой нет → unknown
  const tight: ScenarioProfile = { id: "tight", label: "порог 1 мм", kitchen: { min_passage_mm: 1, chair_pullout_mm: 300, chair_sides: ["y+"] } };
  const hingeRep = run(survey(), [tight]);
  const h = find(hingeRep, DOOR_FRG, "tight");
  assert.equal(h.status, "unknown");
  assert.match(h.needs.join(" "), /сторона навески/);
  // с заданной стороной навески результат однозначен
  const withHinge = run(survey([{ ...FRIDGE_DOOR, hinge: "max" } as SurveyEntry, PMM_DOOR]), [tight]);
  assert.equal(find(withHinge, DOOR_FRG, "tight").status, "pass");
  // порог прохода не задан в профиле — unknown, не pass и не «норма по умолчанию»
  const noMin: ScenarioProfile = { id: "nomin", label: "без порога", kitchen: { chair_pullout_mm: 300, chair_sides: ["y+"] } };
  const nm = run(survey(), [noMin]);
  const r = find(nm, "kitchen.passage.tbl1.y+.chair", "nomin");
  assert.equal(r.status, "unknown");
  assert.match(r.needs.join(" "), /min_passage_mm/);
  assert.ok(!nm.results.some((x) => x.scenario === "nomin" && x.status === "pass"));
});

test("451 (г): труба канализации без отметок — самотёк unknown, уклон не назначается", () => {
  const rep = run();
  const wc = find(rep, GRAVITY_WC, null);
  assert.equal(wc.status, "unknown");
  assert.equal(wc.section, "engineer");
  assert.ok(wc.objects.includes("pp1"), "труба на плане учтена");
  assert.match(wc.explanation, /наличие трубы не подтверждает самотёк/);
  const needs = wc.needs.join(" | ");
  assert.match(needs, /отметка выпуска/);
  assert.match(needs, /отметка врезки/);
  assert.match(needs, /длина трассы/);
  assert.match(needs, /инженера/);
  assert.equal(wc.fact, null);
  assert.equal(wc.criterion, null);
  // полные данные с достаточным перепадом — всё равно не pass (фасонные части и пирог — инженер)
  const full = (outlet: number): SurveyEntry[] => [
    { kind: "elevation", id: "e-out", source: "паспорт унитаза", date: "2026-11-20", element: "wc1", role: "outlet", value_mm: outlet, datum: "плита", state: "finish" },
    { kind: "elevation", id: "e-in", source: "замер", date: "2026-11-20", element: "dc1", role: "inlet", value_mm: 100, datum: "плита", state: "rough" },
    { kind: "route_length", id: "r-wc", source: "замер по трассе", date: "2026-11-20", element: "wc1", value_mm: 1500, state: "rough" },
    { kind: "engineer_param", id: "p-wc", source: "инженер ВК", date: "2026-11-21", element: "wc1", slope: 0.02, document: "схема ВК, вер. 1" },
  ];
  const ok = find(run(survey(full(180))), GRAVITY_WC, null);
  assert.equal(ok.status, "unknown");
  assert.match(ok.explanation, /не допуск к монтажу/);
  const bad = find(run(survey(full(110))), GRAVITY_WC, null);
  assert.equal(bad.status, "conflict");
  assert.deepEqual(bad.fact, { value: 10, unit: "mm" });
  assert.deepEqual(bad.criterion, { op: ">=", value: 30, unit: "mm" });
  // разные базы отметок — unknown
  const mixed = full(180).map((e) => (e.id === "e-in" ? { ...e, datum: "ЧП" } : e)) as SurveyEntry[];
  assert.equal(find(run(survey(mixed)), GRAVITY_WC, null).status, "unknown");
  // раковина без трассы на плане — тоже unknown
  assert.equal(find(rep, "bathroom.bath.gravity.snk1", null).status, "unknown");
});

test("451 (г): чистовой пол и доступ к ревизии — unknown без подтверждения", () => {
  const rep = run();
  assert.equal(find(rep, "bathroom.bath.finish_floor", null).status, "unknown");
  assert.equal(find(rep, "bathroom.bath.revision.dc1", null).status, "unknown");
  const rough = run(survey([{ kind: "finish_floor_level", id: "ff", source: "замер", date: "2026-11-20", element: "bath", value_mm: 60, datum: "плита", state: "rough" }]));
  assert.equal(find(rough, "bathroom.bath.finish_floor", null).status, "unknown");
  const closed = run(survey([{ kind: "revision_access", id: "ra", source: "осмотр", date: "2026-11-20", element: "dc1", access: "closed" }]));
  assert.equal(find(closed, "bathroom.bath.revision.dc1", null).status, "conflict");
  const hatch = run(survey([{ kind: "revision_access", id: "ra", source: "осмотр", date: "2026-11-20", element: "dc1", access: "hatch" }]));
  assert.equal(find(hatch, "bathroom.bath.revision.dc1", null).status, "pass");
});

test("451 (д): два сценария на одной геометрии различимы, модель и входы не мутируют", () => {
  const env = envelope();
  const before = JSON.stringify(env.model);
  const s = survey();
  const sBefore = JSON.stringify(s);
  const profiles = [ONE, PAIR];
  const pBefore = JSON.stringify(profiles);
  const rep = auditLayout({ model: env.model, survey: s, scenarios: profiles });
  assert.equal(JSON.stringify(env.model), before, "модель не изменена");
  assert.equal(JSON.stringify(s), sBefore, "запись обмеров не изменена");
  assert.equal(JSON.stringify(profiles), pBefore, "профили не изменены");
  assert.equal(rep.read_only, true);

  assert.equal(find(rep, CHAIR, "one").status, "pass");
  assert.equal(find(rep, CHAIR, "pair").status, "conflict");
  const row = rep.comparison.find((r) => r.key === CHAIR);
  assert.ok(row);
  assert.deepEqual(row.statuses, { one: "pass", pair: "conflict" });
  assert.equal(row.differs, true);
  // проверки санузла от профиля не зависят: одинаковы в обоих сценариях
  const wc = rep.comparison.find((r) => r.key === GRAVITY_WC);
  assert.ok(wc);
  assert.deepEqual(wc.statuses, { one: "unknown", pair: "unknown" });
  assert.equal(wc.differs, false);
  // сценарий без данных для сравнения: у второго профиля нет требований кухни
  const noKitchen: ScenarioProfile = { id: "nk", label: "без требований кухни" };
  const rep2 = run(survey(), [ONE, noKitchen]);
  assert.equal(find(rep2, "kitchen.passage.tbl1.chair", "nk").status, "unknown");
  // повтор id сценария — ошибка входа
  assert.throws(() => run(survey(), [ONE, ONE]), /повтор id сценария/);
});

test("451: статусы соответствуют модели статусов скила; отчёт Markdown содержит разделы", () => {
  assert.deepEqual(SKILL_STATUS, { pass: "прошло", conflict: "нарушение", unknown: "нет данных", not_applicable: "не применимо" });
  const rep = run();
  for (const r of rep.results) assert.equal(r.skill_status, SKILL_STATUS[r.status]);
  for (const r of rep.results.filter((x) => x.status === "unknown")) assert.ok(r.needs.length > 0, `unknown без «что замерить»: ${r.key}`);
  const md = renderAuditMarkdown(rep);
  assert.match(md, /## Геометрия/);
  assert.match(md, /## Ручная сверка/);
  assert.match(md, /## Инженеру/);
  assert.match(md, /## Сравнение сценариев/);
});
