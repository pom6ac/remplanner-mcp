// 450 — восстановление dev-объекта после пробы-эксперимента (шаг 1): снимает
// РОВНО записи, которые инъецировала 450-plaster-save-experiment.ts, по ИЗВЕСТНЫМ
// ID инъекции (_x450pl1, _x450is1, _x450pc1 — ревью 452 №1: снятие по ID, не
// очисткой слотов; части, не принадлежащие эксперименту, сохраняются), сохраняет
// и сверяет канон против бэкапа с допуском «только скатные заглушки».
// Проба восстановления — часть канона 425/427 (restore обязателен, в том числе
// после внепланового выхода гарда контрольного проекта). readonlyGuard перед
// каждой записью и в finally (ревью 452 №2 — прежний путь project_save шёл без
// гарда). Запуск: node scripts/probes/450-experiment-restore.ts run
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { Model } from "../../src/model/types.ts";
import type { Workspace } from "../../src/workspace.ts";
import { canon, sig } from "./probe-sig.ts";
import { assertEditorPlanMatch, finalExitCode, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { restoreOwnByIds, type OwnRecord } from "./450-restore-own.ts";

const ROOT = gitRepoRoot()!;
const TMP = join(ROOT, ".orca-reports", "tmp");
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 30 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "450-experiment-restore", version: "0.0.0" });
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

let exitCode = 0;
// результат финальной сверки READONLY (456 №2): учитывается в итоговом коде —
// process.exit(локальный 0) больше не затирает process.exitCode гарда
let finalChanged = false;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const editorOf = (): ReturnType<Workspace["editorOrNull"]> =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

// известные ID инъекции 450-plaster-save-experiment.ts (журнал до записи, 452 №1)
const OWN: OwnRecord[] = [
  { key: "plasters", index: -1, ids: ["_x450pl1"] },
  { key: "isolations", index: -1, ids: ["_x450is1"] },
  { key: "plasters_ceilings", index: 0, ids: ["_x450pc1"] },
];

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
try {
  const ids = probeWriteEnv();
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-450.json`);
  if (!existsSync(backupPath)) {
    console.error(`нет бэкапа ${backupPath} — восстановление без бэкапа ЗАПРЕЩЕНО (канон 425/427) — СТОП`);
    process.exit(1);
  }
  const bm = (JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model as Model;
  await roGuard.assertUnchanged("before");

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  const ws = wsOf();
  if (!ws) throw new Error("workspace не открыт");
  // та же комната, что в эксперименте (выбор детерминирован моделью)
  const rooms = (ws.model.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
  let target: { rid: string; rec: Record<string, unknown>; area: number } | null = null;
  for (const [rid, r] of Object.entries(rooms)) {
    if (r["role"] === "balcony") continue;
    const poly = r["polygon"] as Array<{ x: number; y: number }> | undefined;
    if (!poly || poly.length < 3) continue;
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    area = Math.abs(area) / 2;
    if (!target || area > target.area) target = { rid, rec: r, area };
  }
  if (!target) throw new Error("комната не найдена");
  const rid = target.rid;
  // подтверждение: записи эксперимента на месте — поиск ПО ID ИНЪЕКЦИИ по всем
  // слотам контейнеров (не по индексу слота и не по типу, 452 №1)
  const found = (key: OwnRecord["key"], id: string): boolean => {
    const arr = Array.isArray((target!.rec as Record<string, unknown>)[key])
      ? (target!.rec as Record<string, unknown>)[key] as Array<Record<string, unknown>> : [];
    return arr.some((slot) => {
      if (!slot || slot["exist"] !== true) return false;
      if (key.endsWith("_ceilings")) return slot["id"] === id;
      return id in ((slot["parts"] ?? {}) as Record<string, unknown>);
    });
  };
  const present = OWN.filter((r) => r.ids.every((id) => found(r.key, id)));
  console.log(`комната (id в журнале): записи эксперимента по ID — найдено ${present.length}/${OWN.length} ` +
    `(${OWN.map((r) => `${r.key}:${r.ids.join(",")}${present.includes(r) ? "" : " — нет"}`).join("; ")})`);
  if (present.length === 0) {
    console.log("записи эксперимента не найдены (уже сняты?) — восстановление холостое, сверка sig продолжается");
  }
  const touched = ws.apply("450-experiment-restore", (m: Model) => restoreOwnByIds(m, rid, present));
  console.log(`restore по ID инъекции: контейнеров с правками ${touched}`);
  await roGuard.assertUnchanged("save:restore");
  const s = await call("project_save", {}) as { verified?: boolean };
  console.log(`save restore: verified=${String(s["verified"])}`);
  if (!s["verified"]) throw new Error("save restore не verified");
  await delay(5500);
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(got.model) === sig(bm);
  check(same, `sig (итог) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) {
    const a = canon(structuredClone(bm)), b = canon(structuredClone(got.model));
    const out: string[] = [];
    const walk = (x: unknown, y: unknown, path: string, depth = 0): void => {
      const as = JSON.stringify(x), bs = JSON.stringify(y);
      if (as === bs) return;
      if (depth >= 6 || as === undefined || bs === undefined) { out.push(`${path}: REF=${as?.slice(0, 90)} CUR=${bs?.slice(0, 90)}`); return; }
      if (Array.isArray(x) && Array.isArray(y)) {
        if (x.length !== y.length) out.push(`${path}: len ${x.length} → ${y.length}`);
        for (let i = 0; i < Math.max(x.length, y.length); i++) walk(x[i], y[i], `${path}[${i}]`, depth + 1);
        return;
      }
      if (x && y && typeof x === "object" && typeof y === "object") {
        for (const k of [...new Set([...Object.keys(x as object), ...Object.keys(y as object)])].sort()) walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
        return;
      }
      out.push(`${path}: REF=${String(as).slice(0, 90)} CUR=${String(bs).slice(0, 90)}`);
    };
    walk(a, b, "$");
    const other = out.filter((l) => !l.includes("_slopes"));
    console.log(`канон-дифф: всего ${out.length}, кроме скатов ${other.length}`);
    for (const l of other.slice(0, 20)) console.log("  ДРУГОЕ:", l);
    check(other.length === 0, "канон-дифф: кроме скатов расхождений нет");
  }
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
  try {
    // восстановление при частичном выполнении — тоже по ID инъекции, с гардом (452 №1)
    const w = wsOf();
    if (w) {
      const rooms = (w.model.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
      const rid = Object.keys(rooms)[0];
      if (rid) {
        const touched = w.apply("450-experiment-restore", (m: Model) => restoreOwnByIds(m, rid, OWN));
        console.error(`restore (catch): контейнеров с правками ${touched}`);
        if (roGuard !== null) await roGuard.assertUnchanged("save:restore-catch");
        const s = await call("project_save", {}) as { verified?: boolean };
        console.error(`save (restore-catch): verified=${String(s["verified"])}`);
        await delay(5500);
      }
    }
  } catch (re) { console.error("restore (catch) НЕ УДАЛСЯ:", String((re as Error).message).slice(0, 250)); }
} finally {
  try {
    if (roGuard !== null) finalChanged = await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
exitCode = finalExitCode(exitCode, finalChanged);
console.log("EXIT:", exitCode);
process.exit(exitCode);
