// 430b: съём эталонов apply-инструментов листов «Штукатурка» и «Изоляция» на
// PRO-аккаунте (этап 430, п.1; часть 2 этапа 429 на PRO-тарифе).
// 429 показал: на бесплатном тарифе все apply-ключи этих листов PRO — клики
// невозможны. На PRO-тарифе (430a: is_pro-класс снят, клики активируют
// инструменты) каждый apply-ключ снимается полным циклом канона 425/429:
//   project_open → клик по комнате (центр = «на всю комнату», грань стены =
//   «на отдельную стену») → дифф project.copy("server") → пробное снятие
//   remove-инструментом (save только после доказанного снятия) → повторное
//   применение → save → reopen → независимый loadModel → черновик эталона
//   (tmp/430-etalon-<key>.json) → restore remove-инструментом → save →
//   sig == бэкап. Бэкап fail-closed: КОРНЕВОЙ .orca-reports/backup-<dev>-430.json
//   (прогон 1 с REMPLANNER_PROBE_WRITE_BACKUP=1, не перезаписывается).
// ID — только из env; контрольный проект — readonlyGuard (канон 425).
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/430b-plaster-isolation-pro.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import { sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, probeWriteEnv, assertTargetPair, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { clearFog, clickAt, escape, pickTool, switchSheet, type P } from "./phase2-lib.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-430.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 50 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "430b-plaster-isolation-pro", version: "0.0.0" });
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
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона>");
  process.exit(1);
}
const capturedPath = (n: number): string => join(TMP, `430-captured-${runN}-${n}.json`);
let capturedN = 0;
while (existsSync(capturedPath(capturedN))) capturedN++;
const CAPTURED = capturedPath(capturedN);
type Original = { keys: { key: string; room_id: string; fields: string[] }[] };
let original: Original = { keys: [] };
const journal = (): void => writeFileSync(CAPTURED, JSON.stringify(original, null, 1) + "\n");

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

const DECOR_FIELDS = [
  "plasters", "isolations", "plasters_ceilings", "plasters_slopes", "isolations_slopes",
  "decors", "decors_slopes", "hydroisolations", "hydroisolations_walls", "warms_walls",
  "floors", "ceilings", "caps",
] as const;

/** Кандидаты: все apply-ключи листов «Штукатурка»/«Изоляция» (429 §2, все PRO на free). */
const CANDIDATES: { sheet: string; key: string; removeKey: string }[] = [
  { sheet: "shtukaturka", key: "plaster_visual", removeKey: "remove_plaster" },
  { sheet: "shtukaturka", key: "plaster_full", removeKey: "remove_plaster" },
  { sheet: "shtukaturka", key: "plaster_visual_ceiling", removeKey: "remove_plaster" },
  { sheet: "shtukaturka", key: "plaster_full_ceiling", removeKey: "remove_plaster" },
  { sheet: "isolation", key: "isolation_cotton", removeKey: "remove_isolation" },
  { sheet: "isolation", key: "isolation_penoplex", removeKey: "remove_isolation" },
  { sheet: "isolation", key: "isolation_zips", removeKey: "remove_isolation" },
  { sheet: "isolation", key: "isolation_soundline", removeKey: "remove_isolation" },
  { sheet: "isolation", key: "isolation_membrane", removeKey: "remove_isolation" },
  { sheet: "isolation", key: "isolation_roll", removeKey: "remove_isolation" },
];

const decorState = (page: import("playwright-core").Page) => page.evaluate((FIELDS) => {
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
  if (!best || best.d < 45) throw new Error("в комнате нет точки дальше 45 см от стен — СТОП до записи");
  return best.p;
};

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

  const backupPath = backupPathOf(ids.objectId);
  if (runN !== "1" && (process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1" || !existsSync(backupPath))) {
    console.error(`RUN_N=${runN}: повторный прогон идёт без записи бэкапа и только при существующем ${backupPath} — СТОП`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  if (existsSync(backupPath)) {
    console.log("backup exists — НЕ перезаписывается:", backupPath);
  } else if (phase_run() && process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1") {
    const beforeModel: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    writeFileSync(backupPath, JSON.stringify(beforeModel, null, 1) + "\n");
    console.log("backup written (run + REMPLANNER_PROBE_WRITE_BACKUP=1):", backupPath);
  } else {
    console.error(`нет бэкапа ${backupPath} — СТОП (пишется только фазой run с REMPLANNER_PROBE_WRITE_BACKUP=1)`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Record<string, unknown>;
  await roGuard.assertUnchanged("before");

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const editor = editorOf();
  if (!editor) throw new Error("редактор не открыт");
  const page = editor.page;

  const st = await call("editor_status", {}) as { global_version?: unknown };
  const liveV = st["global_version"] === null || st["global_version"] === undefined ? null : Number(st["global_version"]);
  console.log(`editor_status global_version=${String(liveV)}`);

  const room = chooseRoom(bm);
  const centerClick = roomCenterClick(room.poly);
  const faceClick = wallFaceClick(room.poly);
  console.log(`комната съёма: (id только в журнале ${CAPTURED.split("/").pop()}), клик центра ${JSON.stringify(centerClick)}, у стены ${JSON.stringify(faceClick)}`);

  let candidateN = 0;
  for (const cand of CANDIDATES) {
    candidateN++;
    console.log(`=== ${cand.sheet}/${cand.key} ===`);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    await assertEditorPlanMatch(editorOf(), ids.planId);
    await switchSheet(page, cand.sheet);
    await clearFog(page);
    const pick = await pickTool(page, cand.key);
    if (pick !== "ok") {
      check(false, `${cand.key}: выбор инструмента не удался (${pick}) — пропуск без записи`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(4000);
      continue;
    }
    const before = await decorState(page);
    await clickAt(page, centerClick);
    await escape(page);
    let after = await decorState(page);
    let changedRooms = Object.keys(after).filter((rid) => JSON.stringify(after[rid]) !== JSON.stringify(before[rid] ?? null));
    let scope = "room";
    if (changedRooms.length === 0) {
      await pickTool(page, cand.key);
      await clickAt(page, faceClick);
      await escape(page);
      after = await decorState(page);
      changedRooms = Object.keys(after).filter((rid) => JSON.stringify(after[rid]) !== JSON.stringify(before[rid] ?? null));
      scope = "wall";
    }
    if (changedRooms.length === 0) {
      check(false, `${cand.key}: клик по комнате не создаёт записей (центр и грань стены) — пропуск без записи`);
      continue;
    }
    check(true, `${cand.key}: клик (${scope}) создал записи в комнатах: ${changedRooms.join(", ")}`);

    // пробное снятие — save только после доказанного снятия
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
      console.log(`FAIL: ${cand.key}: снятие не вернуло исходное состояние — записи на сервер НЕ сохраняются (reload без save)`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(4000);
      exitCode = 1;
      continue;
    }
    check(true, `${cand.key}: снятие ${cand.removeKey} вернуло исходное состояние рабочей модели`);

    // повторное применение → save → reopen → независимый loadModel
    await pickTool(page, cand.key);
    if (scope === "room") { await clickAt(page, centerClick); } else { await clickAt(page, faceClick); }
    await escape(page);
    const applied = await decorState(page);
    const touched = Object.keys(applied).filter((rid) => JSON.stringify(applied[rid]) !== JSON.stringify(before[rid] ?? null));
    check(touched.length > 0, `${cand.key}: повторное применение (${scope}) создало записи в комнатах: ${touched.join(", ")}`);
    original.keys.push({ key: cand.key, room_id: touched.join(","), fields: [...DECOR_FIELDS] });
    journal();
    await roGuard.assertUnchanged(`save:${cand.key}`);
    const r = await call("project_save", {}) as { verified?: boolean };
    console.log(`save ${cand.key}: verified=${String(r["verified"])}`);
    if (!r["verified"]) throw new Error(`save ${cand.key} не verified`);
    await delay(5500);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    await assertEditorPlanMatch(editorOf(), ids.planId);
    const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const draft: Record<string, unknown> = {
      _source: { probe: "scripts/probes/430b-plaster-isolation-pro.ts", run: runN, date: new Date().toISOString(), global_version: liveV, tool: cand.key, sheet: cand.sheet, scope, note: "дифф «до/после»: бэкап dev-объекта против независимого loadModel после save/reopen; id комнат/частей обезличиваются при переносе в tests/fixtures" },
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
      if (Object.keys(fields).length) rooms["0"] = fields;
    }
    writeFileSync(join(TMP, `430-etalon-${cand.key}.json`), JSON.stringify(draft, null, 1) + "\n");
    check(Object.keys(rooms).length > 0, `${cand.key}: записи пережили save/reopen (независимый loadModel) — черновик эталона tmp/430-etalon-${cand.key}.json`);

    // восстановление
    await pickTool(page, cand.removeKey);
    if (scope === "room") { await clickAt(page, centerClick); } else { await clickAt(page, faceClick); }
    await escape(page);
    const afterRestore = await decorState(page);
    const restoreOk = Object.keys(afterRestore).every((rid) => JSON.stringify(afterRestore[rid]) === JSON.stringify(before[rid] ?? null));
    check(restoreOk, `${cand.key}: restore (${cand.removeKey}) вернул исходное состояние рабочей модели`);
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
  try {
    if (roGuard !== null) await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);

function phase_run(): boolean {
  return (process.argv[2] ?? "run") === "run";
}
