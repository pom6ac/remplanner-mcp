// 450 — живая проба инструментов штукатурки и изоляции (этап 450, план 430 п.1).
// Канон 419/425/427: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-450.json
// (fail-closed, WRITE_BACKUP=1 только в прогоне 1, не перезаписывается; к этапу 450
// бэкап уже снят экспериментом шага 1 — проба его переиспользует),
// readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// restore в конце, итоговый sig == бэкап (допуск: только заглушки *_slopes
// {exist:false} — решение координатора 430). ≤3 прогонов (RUN_N), ≤3 запусков.
// Сценарий: project_open → сопоставление бэкапа и текущего состояния, гард пустых
// целей → для 1 комнаты: room_plaster_apply plaster_visual (scope=wall) → save →
// reopen → независимый loadModel (записи живы ПО ЖУРНАЛУ ID) →
// room_plaster_apply plaster_full_ceiling (scope=room) → save → reopen →
// room_isolation_apply isolation_cotton (scope=wall) → save → reopen →
// восстановление ТОЛЬКО своих записей по журналу ID (452 №1: никаких очисток
// слотов целиком, свидетель существовавших записей сохраняется) → save →
// канон-дифф vs бэкап.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/450-plaster-isolation-live.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon, sig } from "./probe-sig.ts";
import type { Model } from "../../src/model/types.ts";
import type { Workspace } from "../../src/workspace.ts";
import { assertEditorPlanMatch, finalExitCode, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import {
  aliveIdsOf, captureOwn, entriesOf, ownRecordsAlive, restoreOwnByIds, targetEdgeProblems,
  type LiningKey, type OwnRecord,
} from "./450-restore-own.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-450.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "450-plaster-isolation-live", version: "0.0.0" });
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

let exitCode = 0;
// результат финальной сверки READONLY (456 №2): учитывается в итоговом коде —
// process.exit(локальный 0) больше не затирает process.exitCode гарда
let finalChanged = false;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const editorOf = (): ReturnType<import("../../src/workspace.ts").Workspace["editorOrNull"]> | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<import("../../src/workspace.ts").Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Канон-дифф (по канону probe-sig): пути «до → после»; возврат — кроме скатов. */
function canonDiffOther(before: unknown, after: unknown): { all: number; other: string[] } {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string, depth = 0): void => {
    const as = JSON.stringify(a), bs = JSON.stringify(b);
    if (as === bs) return;
    if (depth >= 6) { out.push(`${path}: BEFORE=${as?.slice(0, 100)} AFTER=${bs?.slice(0, 100)}`); return; }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) out.push(`${path}: len ${a.length} → ${b.length}`);
      for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`, depth + 1);
      return;
    }
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const k of [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort()) {
        walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
      }
      return;
    }
    out.push(`${path}: BEFORE=${String(as).slice(0, 100)} AFTER=${String(bs).slice(0, 100)}`);
  };
  walk(canon(structuredClone(before)), canon(structuredClone(after)), "$");
  return { all: out.length, other: out.filter((l) => !l.includes("_slopes")) };
}

/** Комната пробы: наибольшая не-balcony с рёбрами (детерминированный выбор). */
function chooseRoom(model: Model): { rid: string; wallA: string } {
  const rooms = (model.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
  let best: { rid: string; area: number; wallA: string } | null = null;
  for (const [rid, r] of Object.entries(rooms)) {
    if (r["role"] === "balcony") continue;
    const poly = r["polygon"] as Array<{ x: number; y: number }> | undefined;
    const edges = r["edges"] as Array<{ pid?: string }> | undefined;
    if (!poly || poly.length < 3 || !edges || edges.length < 1) continue;
    const pid = edges.find((e) => typeof e.pid === "string" && e.pid !== "")?.pid;
    if (!pid) continue;
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    area = Math.abs(area) / 2;
    if (!best || area > best.area) best = { rid, area, wallA: pid };
  }
  if (!best) throw new Error("в бэкапе нет комнаты с рёбрами и стенами — проба невозможна, СТОП до записи");
  return { rid: best.rid, wallA: best.wallA };
}

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
// журнал СВОИХ записей и комната пробы объявлены до try: восстановление при
// частичном выполнении (catch) идёт по тому же журналу ID (ревью 452 №1)
let probeRid = "";
const own: OwnRecord[] = [];
try {
  const ids = probeWriteEnv();
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));

  const backupPath = backupPathOf(ids.objectId);
  if (runN !== "1" && (process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1" || !existsSync(backupPath))) {
    console.error(`RUN_N=${runN}: повторный прогон идёт без записи бэкапа и только при существующем ${backupPath} — СТОП`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  if (existsSync(backupPath)) {
    console.log("backup exists — НЕ перезаписывается:", backupPath);
  } else if (process.argv[2] === "run" && process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1") {
    const beforeModel: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    writeFileSync(backupPath, JSON.stringify(beforeModel, null, 1) + "\n");
    console.log("backup written (run + REMPLANNER_PROBE_WRITE_BACKUP=1):", backupPath);
  } else {
    console.error(`нет бэкапа ${backupPath} — СТОП (пишется только фазой run с REMPLANNER_PROBE_WRITE_BACKUP=1)`);
    await closeBrowser().catch(() => {});
    process.exit(1);
  }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as Model;
  await roGuard.assertUnchanged("before");

  const { rid, wallA } = chooseRoom(bm);
  probeRid = rid;
  console.log(`комната пробы: (id только в журнале пробы), стена apply: (id сайта только в журнале)`);

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");

  // ---------- сопоставление бэкапа и текущего состояния до первой записи (452 №1) ----------
  const current: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const curSame = sig(current.model) === sig(bm);
  check(curSame, `сопоставление до записи: текущее состояние dev-объекта == бэкап (${curSame ? "OK" : "РАСХОЖДЕНИЕ"})`);
  if (!curSame) throw new Error("dev-объект не совпадает с бэкапом до первой записи — СТОП (пустые цели не гарантированы)");

  const ws = wsOf();
  if (!ws) throw new Error("workspace не открыт");
  const wsRoom = (((ws.model as Model).rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!wsRoom) throw new Error("комната пробы не найдена в рабочей модели — СТОП");
  const wsEdges = Array.isArray(wsRoom["edges"]) ? wsRoom["edges"] as Array<{ pid?: string }> : [];
  // apply scope=wall затрагивает ВСЕ рёбра с этим pid (ревью 456 №1) — цели
  // проверяются на каждом, не только на первом (findIndex)
  const wallIdxs = wsEdges.flatMap((e, i) => (e.pid === wallA ? [i] : []));
  if (wallIdxs.length === 0) throw new Error("ребро стены apply не найдено в рабочей модели — СТОП");

  // гард пустых целей (452 №1, 456 №1): в бэкапе и в рабочей модели на ВСЕХ
  // рёбрах стены apply и в потолочных зонах не должно быть живых записей —
  // иначе apply перезапишет существующее — отказ до первого save
  const assertEmptyTargets = (src: Model, label: string): void => {
    const problems = [
      ...targetEdgeProblems(src, rid, wallA, "plasters", "штукатурка"),
      ...targetEdgeProblems(src, rid, wallA, "isolations", "изоляция"),
    ];
    const pc = aliveIdsOf(src, rid, "plasters_ceilings");
    if (pc.size > 0) problems.push(`потолочная штукатурка (${pc.size} зон — apply пишет все зоны)`);
    if (problems.length > 0) {
      throw new Error(`${label}: цели пробы не пусты (${problems.join("; ")}) — пустые цели не найдены — СТОП до записи`);
    }
  };
  assertEmptyTargets(bm, "бэкап");
  assertEmptyTargets(ws.model as Model, "рабочая модель");
  check(true, "гард пустых целей: бэкап и рабочая модель — цели свободны");

  // свидетель существовавших записей комнаты (все контейнеры): после восстановления
  // живые ID обязаны совпасть — чужие части/зоны сохраняются (452 №1)
  const WITNESS_KEYS = ["plasters", "isolations", "plasters_ceilings", "isolations_ceilings"] as const;
  const witnessBefore = new Map<LiningKey, Map<number, string[]>>(WITNESS_KEYS.map((k) => [k, aliveIdsOf(ws.model as Model, rid, k)] as const));
  console.log(`свидетель до пробы: ${WITNESS_KEYS.map((k) => `${k}=${witnessBefore.get(k)!.size}`).join(", ")}`);
  const witnessSame = (m: Model): boolean =>
    WITNESS_KEYS.every((k) => {
      const beforeMap = witnessBefore.get(k)!;
      const afterMap = aliveIdsOf(m, rid, k);
      if (beforeMap.size !== afterMap.size) return false;
      return [...beforeMap.entries()].every(([i, ids]) => {
        const gotIds = [...(afterMap.get(i) ?? [])].sort();
        const want = [...ids].sort();
        return want.length === gotIds.length && want.every((id, j) => id === gotIds[j]);
      });
    });

  // журнал СВОИХ записей: capture до/после каждого apply, пишется в tmp сразу
  // (452 №1, 456 №1 — с ИСХОДНЫМИ записями затронутых рёбер: откат восстанавливает
  // прежние части, а не только удаляет новые)
  const journalPath = join(TMP, `453-captured-${runN}.json`);
  const captureStep = (key: LiningKey, beforeIds: Map<number, string[]>, beforeEntries: Map<number, Record<string, unknown>>): void => {
    const w = wsOf();
    if (!w) throw new Error("workspace не открыт при захвате журнала");
    const step = captureOwn(beforeIds, aliveIdsOf(w.model as Model, rid, key), key, beforeEntries);
    own.push(...step);
    writeFileSync(journalPath, JSON.stringify({ slots: own.length, records: own }, null, 1) + "\n");
    console.log(`журнал (${key}): всего слотов с записями пробы ${own.length}`);
  };

  // ---------- 1: plaster_visual (scope=wall) ----------
  const before1 = aliveIdsOf(ws.model as Model, rid, "plasters");
  const beforeEntries1 = entriesOf(ws.model as Model, rid, "plasters");
  let res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_visual", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_visual (scope=wall): создано частей ${String(res["parts"])}`);
  captureStep("plasters", before1, beforeEntries1);
  await roGuard.assertUnchanged("save:1");
  let s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (plaster_visual): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  let got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(ownRecordsAlive(got.model as Model, rid, own),
    "reopen + независимый loadModel: записи пробы живы на сервере (по журналу ID)");

  // ---------- 2: plaster_full_ceiling (scope=room) ----------
  const before2 = aliveIdsOf(ws.model as Model, rid, "plasters_ceilings");
  const beforeEntries2 = entriesOf(ws.model as Model, rid, "plasters_ceilings");
  res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_full_ceiling", scope: "room" }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_full_ceiling (scope=room): создано ${String(res["parts"])}`);
  captureStep("plasters_ceilings", before2, beforeEntries2);
  await roGuard.assertUnchanged("save:plaster_full_ceiling");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (plaster_full_ceiling): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  got = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(ownRecordsAlive(got.model as Model, rid, own),
    "reopen + независимый loadModel: записи пробы живы на сервере (по журналу ID, включая потолочную)");

  // ---------- 3: isolation_cotton (scope=wall) ----------
  const before3 = aliveIdsOf(ws.model as Model, rid, "isolations");
  const beforeEntries3 = entriesOf(ws.model as Model, rid, "isolations");
  res = await call("room_isolation_apply", { room_id: rid, kind: "isolation_cotton", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_isolation_apply isolation_cotton (scope=wall): создано частей ${String(res["parts"])}`);
  captureStep("isolations", before3, beforeEntries3);
  await roGuard.assertUnchanged("save:isolation_cotton");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (isolation_cotton): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  got = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(ownRecordsAlive(got.model as Model, rid, own),
    "reopen + независимый loadModel: записи пробы живы на сервере (по журналу ID, все три фазы)");

  // ---------- восстановление: ТОЛЬКО свои записи по журналу ID (452 №1) ----------
  const restoreOwn = (tag: string): number => {
    const w = wsOf();
    if (!w) throw new Error(`${tag}: workspace не открыт — восстановление по журналу ID невозможно`);
    return w.apply("450-restore-own", (m: Model) => restoreOwnByIds(m, rid, own));
  };
  const touched = restoreOwn("restore");
  check(own.length > 0 && touched > 0, `восстановление по журналу ID: слотов пробы ${own.length}, контейнеров с правками ${touched}`);
  await roGuard.assertUnchanged("save:restore");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (restore): verified=${String(s["verified"])}`);
  await delay(5500);
  const gotFinal: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(!ownRecordsAlive(gotFinal.model as Model, rid, own), "своих записей на сервере больше нет (по журналу ID)");
  check(witnessSame(gotFinal.model as Model), "существовавшие до пробы записи комнаты сохранены (свидетель живых ID)");
  const same = sig(gotFinal.model) === sig(bm);
  check(same, `sig (итог) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) {
    const d = canonDiffOther(bm, gotFinal.model);
    console.log(`канон-дифф: всего ${d.all}, кроме скатов ${d.other.length}`);
    for (const line of d.other.slice(0, 20)) console.log("  ДРУГОЕ:", line);
    writeFileSync(join(TMP, `450-canon-diff-${runN}.json`), JSON.stringify(d.other, null, 1) + "\n");
    check(d.other.length === 0, `канон-дифф: кроме скатов расхождений нет (${d.other.length})`);
  }
  // негативная живая проверка remove: после восстановления снимать нечего — отказ,
  // модель не меняется (проверяется только если чужих записей в комнате нет —
  // иначе remove scope=room тронул бы записи не-пробы)
  if (aliveIdsOf(gotFinal.model as Model, rid, "plasters").size === 0 &&
      aliveIdsOf(gotFinal.model as Model, rid, "plasters_ceilings").size === 0) {
    let refused = false;
    try { await call("room_plaster_remove", { room_id: rid, scope: "room" }); }
    catch (e) { refused = String((e as Error).message).includes("нет штукатурки"); }
    check(refused, "room_plaster_remove после восстановления — отказ (снимать нечего)");
  } else {
    console.log("негативная проверка remove пропущена: в комнате есть живые записи не-пробы");
  }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
  try {
    // восстановление при частичном выполнении — тоже по журналу ID, с гардом (452 №1)
    if (probeRid !== "" && own.length > 0) {
      const w = wsOf();
      if (w) {
        const touched = w.apply("450-restore-own", (m: Model) => restoreOwnByIds(m, probeRid, own));
        console.error(`restore (catch): слотов пробы ${own.length}, контейнеров с правками ${touched}`);
        if (roGuard !== null) await roGuard.assertUnchanged("save:restore-catch");
        const s = await call("project_save", {}) as { verified?: boolean };
        console.error(`save (restore-catch): verified=${String(s["verified"])}`);
        await delay(5500);
      } else {
        console.error("restore (catch): workspace не открыт — восстановление невозможно");
      }
    }
  } catch (re) { console.error("restore (catch) НЕ УДАЛСЯ:", String((re as Error).message).slice(0, 250)); }
  try {
    const ids = probeWriteEnv();
    const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const backupPath = backupPathOf(ids.objectId);
    if (existsSync(backupPath)) {
      const bm = (JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model;
      console.error("sig (catch) vs backup:", sig(after.model) === sig(bm) ? "OK" : "РАСХОЖДЕНИЕ");
    }
  } catch (ce) { console.error("sig (catch) недоступен:", String((ce as Error).message).slice(0, 150)); }
} finally {
  try {
    if (roGuard !== null) finalChanged = await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
exitCode = finalExitCode(exitCode, finalChanged);
console.log("EXIT:", exitCode);
process.exit(exitCode);
