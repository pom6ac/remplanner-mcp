// 429: съём эталонов UI для штукатурки стен (лист «Штукатурка», shtukaturka) и
// изоляции стен/потолка (лист «Изоляция», isolation) — этап 3 бэклога 418, часть 1
// (.orca-reports/418-backlog-scout.md §3 C/D, §6 п.3–4). ID — ТОЛЬКО из env
// командной строки, в файл не пишутся; dev-объект открывается только этой
// закоммиченной пробой, новые проекты не создаются.
//
// Разведка 429-anon-recon (анонимный проект, global_version 769) показала: в
// разметке НЕТ инструментов с ключами plaster_wall / isolation_wall /
// isolation_ceiling_cotton (isolation_ceiling_cotton отсутствует в DOM вовсе),
// а ВСЕ создающие инструменты листов «Штукатурка» (plaster_visual, plaster_full,
// plaster_visual_ceiling, plaster_full_ceiling) и «Изоляция» (isolation_cotton,
// isolation_penoplex, isolation_zips, isolation_soundline, isolation_membrane,
// isolation_roll) помечены is_pro и входят в PRO_EDITOR_KEYS. Бесплатные
// инструменты листов — только снятие (remove_plaster, remove_isolation).
// Поэтому проба работает так (fail-closed по заданию «PRO-ключ не трогать»):
//   1) editor_status → global_version, сверка с офлайн-копиями бандла
//      (268-app.js — копия ноября, 429-app.js — свежая копия этого этапа);
//   2) гарды канона 425 (probe-guard: пара объект/план fail-closed, READONLY-
//      гард по корневому эталону БЕЗ REF_INIT, assertEditorPlanMatch); бэкап
//      dev-объекта fail-closed: КОРНЕВОЙ .orca-reports/backup-<OBJECT_ID>-429.json —
//      АБСОЛЮТНЫЙ путь через gitRepoRoot, НЕ перезаписывается, пишется ТОЛЬКО
//      при REMPLANNER_PROBE_WRITE_BACKUP=1, при отсутствии — стоп;
//   3) project_open + render_plan + гард плана;
//   4) рекон разметки листов shtukaturka/isolation/ceiling БЕЗ кликов по
//      комнате: видимые plannertool_* (ключ, заголовок, is_pro), классификация
//      по PRO_EDITOR_KEYS; целевые ключи задачи и свободные apply-кандидаты;
//   5) если свободный apply-кандидат нашёлся — полный цикл съёма НА КАЖДЫЙ:
//      клик по комнате как пользователь → дифф project.copy("server") до/после →
//      пробное снятие remove-инструментом листа (если не снялось — записей на
//      сервер НЕ сохраняем: reload страницы, FAIL) → повторное применение →
//      model_save через MCP (assertUnchanged READONLY перед записью, журнал) →
//      reopen → независимый loadModel → черновик эталона
//      (корневой tmp/429-etalon-<key>.json, id обезличиваются при переносе в
//      tests/fixtures) → восстановление remove-инструментом → save →
//      sig == бэкап (канон probe-sig). Восстановление — по правилам 425
//      (427): трогаем только свои записи этого прогона (журнал комнат/полей),
//      сверка с бэкапом; без бэкапа — НИЧЕГО не удалять, STOP;
//   6) если свободных apply-кандидатов нет (ожидаемый исход на бесплатном
//      тарифе) — записей НЕ создаём и НЕ сохраняем: честный вывод с тем, что
//      видно на странице, без синтетических эталонов;
//   7) finally: sig dev vs backup, roGuard.checkFinal, closeBrowser.
// ≤30 запросов/мин (лимитер MCP), save не чаще раза в 5 с, ≤3 прогонов
// (лог каждого — свой файл tmp/429-<N>.log, задаётся перенаправлением).
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/429-plaster-isolation-ui.ts run
// RUN_N≥2 — повторный прогон БЕЗ REMPLANNER_PROBE_WRITE_BACKUP и только при
// существующем бэкапе (канон 406/419/425).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { PRO_EDITOR_KEYS } from "../../src/server/pro-editor-keys.generated.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import type { Page } from "playwright-core";
import { sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, assertTargetPair, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { clearFog, clickAt, escape, pickTool } from "./phase2-lib.ts";
import type { P } from "./phase2-lib.ts";

const phase = process.argv[2] ?? "run";
const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-429.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 14 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "429-plaster-isolation-ui", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 600)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона> — журнал пишется по номеру, не перезаписывается");
  process.exit(1);
}
const capturedPath = (n: number): string => join(TMP, `429-captured-${runN}-${n}.json`);
let capturedN = 0;
while (existsSync(capturedPath(capturedN))) capturedN++;
const CAPTURED = capturedPath(capturedN);
/** Журнал исходных значений: комнаты/поля отделки, затронутые этим прогоном. */
type Original = { rooms: { room_id: string; fields: string[] }[] };
let original: Original = { rooms: [] };
const journal = (): void => writeFileSync(CAPTURED, JSON.stringify(original, null, 1) + "\n");

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Коллекции отделки комнат, которые может менять лист «Штукатурка»/«Изоляция». */
const DECOR_FIELDS = [
  "plasters", "isolations", "plasters_ceilings", "plasters_slopes", "isolations_slopes",
  "decors", "decors_slopes", "hydroisolations", "hydroisolations_walls", "warms_walls",
  "floors", "ceilings", "caps",
] as const;

/** Офлайн-копия бандла: window.global_version из первых байтов файла. */
const offlineVersion = (file: string): number | null => {
  const p = join(ROOT_DIR(), ".orca-reports", "tmp", file);
  if (!existsSync(p)) return null;
  const head = readFileSync(p, { encoding: "utf8" }).slice(0, 200);
  const m = /window\.global_version=(\d+)/.exec(head);
  return m ? Number(m[1]) : null;
};

type ToolInfo = { key: string; title: string; is_pro_class: boolean; group_is_pro: boolean; in_pro_keys: boolean; visible: boolean };

/** Разметка листа: ВСЕ plannertool_* документа с классами/заголовками (без кликов по комнате). */
async function dumpTools(page: Page): Promise<ToolInfo[]> {
  return (await page.evaluate(() => {
    const out: ToolInfo[] = [];
    for (const el of Array.from(document.querySelectorAll('[id^="plannertool_"]')) as HTMLElement[]) {
      const group = el.closest(".tools_item, .subtools_item") as HTMLElement | null;
      out.push({
        key: el.id.replace(/^plannertool_/, ""),
        title: (el.getAttribute("title") ?? el.textContent ?? "").trim().slice(0, 80),
        is_pro_class: el.classList.contains("is_pro"),
        group_is_pro: !!(group && group.classList.contains("is_pro")),
        in_pro_keys: false,
        visible: !!el.offsetParent,
      });
    }
    return out;
  })) as ToolInfo[];
}

/** Раскрыть свёрнутые группы субинструментов (data-target), чтобы скрытых кнопок не было. */
const expandGroups = (page: Page): Promise<number> => page.evaluate(() => {
  let n = 0;
  for (const o of Array.from(document.querySelectorAll("[data-target]")) as HTMLElement[]) {
    try { o.click(); n++; } catch { /* */ }
  }
  return n;
});

const isFree = (t: ToolInfo): boolean => !t.is_pro_class && !t.group_is_pro && !t.in_pro_keys;

/** Состояние коллекций отделки комнат (компактно: только записи с exist/parts). */
const decorState = (page: Page) => page.evaluate((FIELDS) => {
  const m: any = (window as any).project.copy("server");
  const rooms: Record<string, unknown> = {};
  for (const [rid, r] of Object.entries<any>(m.rooms2 ?? {})) {
    const rec: Record<string, unknown> = {};
    for (const f of FIELDS) {
      const v = (r as any)[f];
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        const live = v.filter((e: any) => e && (e.exist || (e.parts && Object.keys(e.parts).length)));
        if (live.length) rec[f] = live;
      } else if (typeof v === "object" && Object.keys(v).length) {
        const live: Record<string, unknown> = {};
        for (const [k, e] of Object.entries<any>(v)) if (e && (e.exist || (e.parts && Object.keys(e.parts).length))) live[k] = e;
        if (Object.keys(live).length) rec[f] = live;
      }
    }
    if (Object.keys(rec).length) rooms[rid] = rec;
  }
  return rooms;
}, DECOR_FIELDS);

/** Комната съёма: самая большая не-balcony комната бэкапа. */
const chooseRoom = (bm: Record<string, unknown>): { rid: string; poly: Array<{ x: number; y: number }> } => {
  let best: { rid: string; poly: Array<{ x: number; y: number }>; area: number } | null = null;
  for (const [rid, r] of Object.entries((bm["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)) {
    if (r["role"] === "balcony") continue;
    const poly = r["polygon"] as Array<{ x: number; y: number }> | undefined;
    if (!poly || poly.length < 3) continue;
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    area = Math.abs(area) / 2;
    if (!best || area > best.area) best = { rid, poly, area };
  }
  if (!best) throw new Error("в бэкапе нет комнаты с полигоном — съём невозможен, СТОП до записи");
  return { rid: best.rid, poly: best.poly };
};

/** Точка клика «в центре комнаты» (не ближе 45 см к каждому ребру) — применение «на всю комнату». */
const roomCenterClick = (poly: Array<{ x: number; y: number }>): P => {
  const distToSeg = (pt: P, a: P, b: P): number => {
    const vx = b.x - a.x, vy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((pt.x - a.x) * vx + (pt.y - a.y) * vy) / (vx * vx + vy * vy)));
    return Math.hypot(pt.x - (a.x + t * vx), pt.y - (a.y + t * vy));
  };
  let best: { p: P; d: number } | null = null;
  const minX = Math.min(...poly.map((p) => p.x)), maxX = Math.max(...poly.map((p) => p.x));
  const minY = Math.min(...poly.map((p) => p.y)), maxY = Math.max(...poly.map((p) => p.y));
  for (let gx = minX + 5; gx <= maxX - 5; gx += 10) {
    for (let gy = minY + 5; gy <= maxY - 5; gy += 10) {
      const p = { x: gx, y: gy };
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i]!, b = poly[j]!;
        if (((a.y > p.y) !== (b.y > p.y)) && (p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)) inside = !inside;
      }
      if (!inside) continue;
      const d = Math.min(...poly.map((a, i) => distToSeg(p, a, poly[(i + 1) % poly.length]!)));
      if (!best || d > best.d) best = { p, d };
    }
  }
  if (!best || best.d < 45) throw new Error("в комнате нет точки дальше 45 см от стен — клик «на всю комнату» невозможен, СТОП до записи");
  return best.p;
};

/** Точка клика «у внутренней грани самой длинной стены» — применение «на отдельную стену». */
const wallFaceClick = (poly: Array<{ x: number; y: number }>): P => {
  let bestI = 0, bestLen = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) { bestLen = len; bestI = i; }
  }
  const a = poly[bestI]!, b = poly[(bestI + 1) % poly.length]!;
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const nx = (b.y - a.y) / len, ny = -(b.x - a.x) / len;
  const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length, cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
  const p1 = { x: mx + nx * 3, y: my + ny * 3 }, p2 = { x: mx - nx * 3, y: my - ny * 3 };
  const d1 = Math.hypot(p1.x - cx, p1.y - cy), d2 = Math.hypot(p2.x - cx, p2.y - cy);
  return d1 < d2 ? p1 : p2;
};

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  await assertTargetPair(ctx.session(), ids.objectId, ids.planId);
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));

  // бэкап dev-объекта: fail-closed, КОРНЕВОЙ абсолютный путь, не перезаписывается
  const backupPath = backupPathOf(ids.objectId);
  if (runN !== "1" && (process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1" || !existsSync(backupPath))) {
    console.error(`RUN_N=${runN}: повторный прогон идёт без записи бэкапа и только при существующем ${backupPath} — СТОП`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  if (existsSync(backupPath)) {
    console.log("backup exists — НЕ перезаписывается:", backupPath);
  } else if (phase === "run" && process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1") {
    const before: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    writeFileSync(backupPath, JSON.stringify(before, null, 1) + "\n");
    console.log("backup written (run + REMPLANNER_PROBE_WRITE_BACKUP=1):", backupPath);
  } else {
    console.error(`нет бэкапа ${backupPath} — СТОП (пишется только фазой run с REMPLANNER_PROBE_WRITE_BACKUP=1)`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  await roGuard.assertUnchanged("before");

  if (phase !== "run") {
    console.error("фаза: run (у пробы 429 нет отдельной cleanup — restore в finally каждого прогона)");
    process.exit(1);
  }

  // 1. Открытие dev-объекта + гард плана
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт — рекон разметки невозможен");
  const page = editor.page;

  // 2. Свежесть бандла: editor_status (редактор уже открыт) против офлайн-копий
  const st = await call("editor_status", {}) as { global_version?: unknown; compatible?: unknown };
  const liveV = st["global_version"] === null || st["global_version"] === undefined ? null : Number(st["global_version"]);
  const v268 = offlineVersion("268-app.js");
  const v429 = offlineVersion("429-app.js");
  check(v268 !== null && liveV === v268, `свежесть офлайн-копии 268-app.js: editor_status global_version=${String(liveV)}, копия=${String(v268)}`);
  check(v429 !== null && liveV === v429, `свежесть офлайн-копии 429-app.js (этап 429): editor_status global_version=${String(liveV)}, копия=${String(v429)}`);

  // 3. Рекон разметки листов (без кликов по комнате)
  const TARGET_KEYS = ["plaster_wall", "isolation_wall", "isolation_ceiling_cotton"] as const;
  const sheetReport: Record<string, unknown> = {};
  for (const sheet of ["shtukaturka", "isolation", "ceiling"] as const) {
    await page.evaluate((s) => {
      const nav: any = document.querySelector(`.groups_navi_item.plan_${s}`);
      if (nav) nav.click();
    }, sheet);
    await page.waitForTimeout(1500);
    await clearFog(page);
    await expandGroups(page);
    const tools = await dumpTools(page);
    for (const t of tools) t.in_pro_keys = (PRO_EDITOR_KEYS as readonly string[]).includes(t.key);
    const visible = tools.filter((t) => t.visible);
    const rel = visible.filter((t) => /plaster|isolation/i.test(t.key));
    const targets = Object.fromEntries(TARGET_KEYS.map((k) => {
      const t = tools.find((x) => x.key === k);
      return [k, t ? { visible: t.visible, pro: !isFree(t), title: t.title } : "нет в DOM"];
    }));
    const freeApply = visible.filter((t) => isFree(t) && !t.key.startsWith("remove_") && /plaster|isolation/i.test(t.key));
    const freeRemove = visible.filter((t) => isFree(t) && t.key.startsWith("remove_") && /plaster|isolation/i.test(t.key));
    sheetReport[sheet] = { visible_total: visible.length, related: rel, targets, free_apply: freeApply.map((t) => t.key), free_remove: freeRemove.map((t) => t.key) };
    console.log(`лист ${sheet}: видимых plannertool_* ${visible.length}; тема plaster/isolation:`,
      JSON.stringify(rel.map((t) => `${t.key}|${t.title}|${isFree(t) ? "free" : "PRO"}`)));
    console.log(`лист ${sheet}: целевые ключи задачи:`, JSON.stringify(targets));
    console.log(`лист ${sheet}: свободные apply/remove:`, JSON.stringify({ free_apply: sheetReport[sheet] !== undefined ? (sheetReport[sheet] as Record<string, unknown>)["free_apply"] : [], free_remove: (sheetReport[sheet] as Record<string, unknown>)["free_remove"] }));
  }
  writeFileSync(join(TMP, `429-sheet-markup-${runN}.json`), JSON.stringify(sheetReport, null, 1) + "\n");

  // 4. Цикл съёма — только если есть свободный (не-PRO) apply-инструмент
  type Candidate = { sheet: string; key: string; removeKey: string };
  const candidates: Candidate[] = [];
  for (const [sheet, rep] of Object.entries(sheetReport) as Array<[string, Record<string, unknown>]> ) {
    for (const key of (rep["free_apply"] ?? []) as string[]) {
      const removeKey = sheet === "shtukaturka" ? "remove_plaster" : "remove_isolation";
      const hasRemove = ((rep["free_remove"] ?? []) as string[]).includes(removeKey);
      candidates.push({ sheet, key, removeKey: hasRemove ? removeKey : "" });
    }
  }
  if (candidates.length === 0) {
    console.log("PASS: свободных (не-PRO) apply-инструментов тем plaster/isolation в разметке нет — записи rooms2[].plasters/isolations на бесплатном тарифе UI не создаёт; съём эталонов кликом невозможен (честный отчёт, без синтетических эталонов)");
  }
  const room = chooseRoom(bm);
  const centerClick = roomCenterClick(room.poly);
  const faceClick = wallFaceClick(room.poly);
  console.log(`комната съёма: (id только в журнале ${CAPTURED.split("/").pop()}), клик центра ${JSON.stringify(centerClick)}, у стены ${JSON.stringify(faceClick)}`);

  let candidateN = 0;
  for (const cand of candidates.slice(0, 3)) {
    candidateN++;
    console.log(`=== ${cand.sheet}/${cand.key} ===`);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    await assertEditorPlanMatch(editorOf(), ids.planId);
    await page.evaluate((s) => {
      const nav: any = document.querySelector(`.groups_navi_item.plan_${s}`);
      if (nav) nav.click();
    }, cand.sheet);
    await page.waitForTimeout(1500);
    await clearFog(page);
    const pick = await pickTool(page, cand.key);
    if (pick !== "ok") { check(false, `${cand.key}: выбор инструмента не удался (${pick}) — пропуск без записи`); continue; }
    const before = await decorState(page);
    await clickAt(page, centerClick);
    await escape(page);
    const after = await decorState(page);
    const changedRooms = Object.keys(after).filter((rid) => JSON.stringify(after[rid]) !== JSON.stringify(before[rid] ?? null));
    if (changedRooms.length === 0) {
      // второй вариант — клик у внутренней грани стены («на отдельную стену»)
      await clickAt(page, faceClick);
      await escape(page);
      const after2 = await decorState(page);
      const changed2 = Object.keys(after2).filter((rid) => JSON.stringify(after2[rid]) !== JSON.stringify(before[rid] ?? null));
      if (changed2.length === 0) {
        check(false, `${cand.key}: клик по комнате не создаёт записей (центр и грань стены) — пропуск без записи`);
        continue;
      }
      changedRooms.push(...changed2);
    }
    check(true, `${cand.key}: клик создал записи в комнатах: ${changedRooms.join(", ")}`);
    if (!cand.removeKey) {
      console.log(`FAIL: ${cand.key}: remove-инструмент листа недоступен — записи на сервер НЕ сохраняются (reload без save)`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(4000);
      exitCode = 1;
      continue;
    }
    // пробное снятие: только после доказанного снятия идём в save
    const rmPick = await pickTool(page, cand.removeKey);
    if (rmPick !== "ok") {
      console.log(`FAIL: ${cand.key}: ${cand.removeKey} недоступен (${rmPick}) — записи на сервер НЕ сохраняются (reload без save)`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(4000);
      exitCode = 1;
      continue;
    }
    await clickAt(page, centerClick);
    await escape(page);
    const afterRemove = await decorState(page);
    const removedOk = Object.keys(afterRemove).every((rid) => JSON.stringify(afterRemove[rid]) === JSON.stringify(before[rid] ?? null));
    if (!removedOk) {
      console.log(`FAIL: ${cand.key}: снятие ${cand.removeKey} не вернуло исходное состояние — записи на сервер НЕ сохраняются (reload без save)`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(4000);
      exitCode = 1;
      continue;
    }
    check(true, `${cand.key}: снятие ${cand.removeKey} вернуло исходное состояние рабочей модели`);

    // повторное применение → save → reopen → независимый loadModel
    await pickTool(page, cand.key);
    await clickAt(page, centerClick);
    await escape(page);
    const applied = await decorState(page);
    const touched = Object.keys(applied).filter((rid) => JSON.stringify(applied[rid]) !== JSON.stringify(before[rid] ?? null));
    check(touched.length > 0, `${cand.key}: повторное применение создало записи в комнатах: ${touched.join(", ")}`);
    original.rooms.push({ room_id: touched.join(","), fields: [...DECOR_FIELDS] });
    journal();
    await roGuard.assertUnchanged(`save:${cand.key}`);
    const r = await call("project_save", {}) as { verified?: boolean };
    console.log(`save ${cand.key}: verified=${String(r["verified"])}`);
    if (!r["verified"]) throw new Error(`save ${cand.key} не verified`);
    await delay(5500);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    await assertEditorPlanMatch(editorOf(), ids.planId);
    const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    // черновик эталона: дифф «до (бэкап) / после (независимый loadModel)» по комнатам
    const draft: Record<string, unknown> = {
      _source: { probe: "scripts/probes/429-plaster-isolation-ui.ts", run: runN, date: new Date().toISOString(), global_version: liveV, tool: cand.key, sheet: cand.sheet, note: "дифф «до/после»: бэкап dev-объекта против независимого loadModel после save/reopen; id комнат/частей обезличиваются при переносе в tests/fixtures" },
      rooms: {} as Record<string, unknown>,
    };
    const rooms = (draft["rooms"] ?? {}) as Record<string, unknown>;
    for (const rid of touched) {
      const rb = ((bm["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? {};
      const ra = ((got.model["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? {};
      const fields: Record<string, unknown> = {};
      for (const f of DECOR_FIELDS) {
        const bv = rb[f] ?? null, av = ra[f] ?? null;
        if (JSON.stringify(bv) !== JSON.stringify(av)) fields[f] = { before: bv, after: av };
      }
      if (Object.keys(fields).length) rooms["0"] = fields; // id комнаты обезличен
    }
    writeFileSync(join(TMP, `429-etalon-${candidateN}-${cand.key}.json`), JSON.stringify(draft, null, 1) + "\n");
    check(Object.keys(rooms).length > 0, `${cand.key}: записи пережили save/reopen (независимый loadModel) — черновик эталона tmp/429-etalon-${candidateN}-${cand.key}.json`);

    // восстановление: remove-инструмент → save → sig == бэкап
    await pickTool(page, cand.removeKey);
    await clickAt(page, centerClick);
    await escape(page);
    const afterRestore = await decorState(page);
    const restoreOk = Object.keys(afterRestore).every((rid) => JSON.stringify(afterRestore[rid]) === JSON.stringify(before[rid] ?? null));
    check(restoreOk, `${cand.key}: restore (remove-инструмент) вернул исходное состояние рабочей модели`);
    if (!restoreOk) throw new Error(`${cand.key}: restore не удался — save восстановленного НЕ выполняется, требуется ручной разбор`);
    journal();
    await roGuard.assertUnchanged(`restore-save:${cand.key}`);
    const rr = await call("project_save", {}) as { verified?: boolean };
    console.log(`restore save ${cand.key}: verified=${String(rr["verified"])}`);
    if (!rr["verified"]) throw new Error(`restore save ${cand.key} не verified`);
    await delay(5500);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    const got2: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const same = sig(got2.model) === sig(bm);
    check(same, `${cand.key}: sig (итог) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
    if (!same) exitCode = 1;
  }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
  try {
    const ids = probeWriteEnv();
    const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const backupPath = backupPathOf(ids.objectId);
    if (existsSync(backupPath)) console.error("sig (catch) vs backup:", sig(after.model) === sig((JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model) ? "OK" : "РАСХОЖДЕНИЕ");
  } catch (ce) { console.error("sig (catch) недоступен:", String((ce as Error).message).slice(0, 150)); }
} finally {
  if (phase === "run" && roGuard !== null) {
    try {
      await roGuard.checkFinal("итог");
      const ids = probeWriteEnv();
      const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const backupPath = backupPathOf(ids.objectId);
      if (existsSync(backupPath)) {
        const same = sig(after.model) === sig((JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model);
        console.log("sig (финал) vs backup:", same ? "OK" : "РАСХОЖДЕНИЕ");
        if (!same) exitCode = 1;
      }
    } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
