// 450 — живая проба инструментов штукатурки и изоляции (этап 450, план 430 п.1).
// Канон 419/425/427: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-450.json
// (fail-closed, WRITE_BACKUP=1 только в прогоне 1, не перезаписывается; к этапу 450
// бэкап уже снят экспериментом шага 1 — проба его переиспользует),
// readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// restore в конце, итоговый sig == бэкап (допуск: только заглушки *_slopes
// {exist:false} — решение координатора 430). ≤3 прогонов (RUN_N), ≤3 запусков.
// Сценарий: project_open → для 1 комнаты: room_plaster_apply plaster_visual
// (scope=wall) → save → reopen → независимый loadModel (запись жива) →
// room_plaster_apply plaster_full_ceiling (scope=room) → save → reopen →
// room_isolation_apply isolation_cotton (scope=wall) → save → reopen →
// remove обоих контейнеров (scope=room) → save → канон-дифф vs бэкап.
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
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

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
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): ReturnType<import("../../src/workspace.ts").Workspace["editorOrNull"]> | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<import("../../src/workspace.ts").Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Живая запись в сырой модели сервера (независимый loadModel): exist:true с
 *  частями нужного типа (стены) или exist:true с типом (потолок). */
function recordAlive(model: Model, rid: string, field: "plasters" | "isolations", type: string, ceiling: boolean): boolean {
  const room = ((model.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!room) return false;
  if (ceiling) {
    const arr = (room["plasters_ceilings"] ?? []) as Array<Record<string, unknown>>;
    return arr.some((e) => e["exist"] === true && e["type"] === type);
  }
  const arr = (room[field] ?? []) as Array<Record<string, unknown>>;
  return arr.some((e) => {
    if (e["exist"] !== true) return false;
    return Object.values((e["parts"] ?? {}) as Record<string, Record<string, unknown>>).some((p) => p["type"] === type);
  });
};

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
  console.log(`комната пробы: (id только в журнале пробы), стена apply: (id сайта только в журнале)`);

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");

  // ---------- 1: plaster_visual (scope=wall) ----------
  let res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_visual", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_visual (scope=wall): создано частей ${String(res["parts"])}`);
  await roGuard.assertUnchanged("save:1");
  let s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (plaster_visual): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  let got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(recordAlive(got.model as Model, rid, "plasters", "plaster_visual", false),
    "reopen + независимый loadModel: запись plaster_visual жива на сервере");

  // ---------- 2: plaster_full_ceiling (scope=room) ----------
  res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_full_ceiling", scope: "room" }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_full_ceiling (scope=room): создано ${String(res["parts"])}`);
  await roGuard.assertUnchanged("save:plaster_full_ceiling");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (plaster_full_ceiling): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  got = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(recordAlive(got.model as Model, rid, "plasters", "plaster_full_ceiling", true),
    "reopen + независимый loadModel: запись plaster_full_ceiling жива на сервере");

  // ---------- 3: isolation_cotton (scope=wall) ----------
  res = await call("room_isolation_apply", { room_id: rid, kind: "isolation_cotton", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_isolation_apply isolation_cotton (scope=wall): создано частей ${String(res["parts"])}`);
  await roGuard.assertUnchanged("save:isolation_cotton");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (isolation_cotton): verified=${String(s["verified"])}`);
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  got = await loadModel(ctx.session(), ids.objectId, ids.planId);
  check(recordAlive(got.model as Model, rid, "isolations", "isolation_cotton", false),
    "reopen + независимый loadModel: запись isolation_cotton жива на сервере");

  // ---------- восстановление: remove → save → sig == бэкап (допуск скатов) ----------
  const rm1 = await call("room_plaster_remove", { room_id: rid, scope: "room" }) as { parts?: number };
  const rm2 = await call("room_isolation_remove", { room_id: rid, scope: "room" }) as { parts?: number };
  check((rm1["parts"] ?? 0) >= 1 && (rm2["parts"] ?? 0) >= 1,
    `remove: снято штукатурки ${String(rm1["parts"])}, изоляции ${String(rm2["parts"])}`);
  await roGuard.assertUnchanged("save:restore");
  s = await call("project_save", {}) as { verified?: boolean };
  check(s["verified"] === true, `save (restore): verified=${String(s["verified"])}`);
  await delay(5500);
  const gotFinal: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(gotFinal.model) === sig(bm);
  check(same, `sig (итог) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) {
    const d = canonDiffOther(bm, gotFinal.model);
    console.log(`канон-дифф: всего ${d.all}, кроме скатов ${d.other.length}`);
    for (const line of d.other.slice(0, 20)) console.log("  ДРУГОЕ:", line);
    writeFileSync(join(TMP, `450-canon-diff-${runN}.json`), JSON.stringify(d.other, null, 1) + "\n");
    check(d.other.length === 0, `канон-дифф: кроме скатов расхождений нет (${d.other.length})`);
  }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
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
    if (roGuard !== null) await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
