// 450 — восстановление dev-объекта после пробы-эксперимента (шаг 1): снимает
// РОВНО ТЕ записи, которые инъецировала 450-plaster-save-experiment.ts
// (plasters/isolations на рёбрах 2 и 3 комнаты съёма, plasters_ceilings[0]),
// сохраняет и сверяет канон против бэкапа с допуском «только скатные заглушки».
// Проба восстановления — часть канона 425/427 (restore обязателен, в том числе
// после внепланового выхода гарда контрольного проекта). Записывает ТОЛЬКО снятие
// своих записей. Запуск: node scripts/probes/450-experiment-restore.ts run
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
import { assertEditorPlanMatch, probeWriteEnv } from "./probe-guard.ts";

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
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const editorOf = (): ReturnType<Workspace["editorOrNull"]> =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

if (process.argv[2] !== "run") {
  console.error("нужен аргумент run");
  process.exit(1);
}
try {
  const ids = probeWriteEnv();
  const backupPath = join(ROOT, ".orca-reports", `backup-${ids.objectId}-450.json`);
  if (!existsSync(backupPath)) {
    console.error(`нет бэкапа ${backupPath} — восстановление без бэкапа ЗАПРЕЩЕНО (канон 425/427) — СТОП`);
    process.exit(1);
  }
  const bm = (JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model as Model;

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  const ws = wsOf();
  if (!ws) throw new Error("workspace не открыт");
  // та же комната и те же рёбра, что в эксперименте (выбор детерминирован моделью)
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
  const edges = Array.isArray(target.rec["edges"]) ? target.rec["edges"] as Array<{ p1?: { x: number; y: number }; p2?: { x: number; y: number } }> : [];
  const order = edges.map((e, i) => ({ i, len: e.p1 && e.p2 ? Math.hypot(e.p2.x - e.p1.x, e.p2.y - e.p1.y) : 0 })).sort((a, b) => b.len - a.len);
  const eiPlaster = order[0]!.i;
  const eiIsolation = order.find((o) => o.i !== eiPlaster && o.len > 50)!.i;
  // подтверждение: записи эксперимента на месте (снимаем только СВОИ)
  const r = rooms[rid]!;
  const plastersArr = (r["plasters"] ?? []) as Array<Record<string, unknown>>;
  const isolArr = (r["isolations"] ?? []) as Array<Record<string, unknown>>;
  const pcArr = (r["plasters_ceilings"] ?? []) as Array<Record<string, unknown>>;
  const plasterTypes = Object.values((plastersArr[eiPlaster] as Record<string, unknown> | undefined)?.["parts"] ?? {}).map((p) => (p as Record<string, unknown>)["type"]);
  const isolTypes = Object.values((isolArr[eiIsolation] as Record<string, unknown> | undefined)?.["parts"] ?? {}).map((p) => (p as Record<string, unknown>)["type"]);
  const pcType = (pcArr[0] as Record<string, unknown> | undefined)?.["type"];
  console.log(`комната (id в журнале): plaster[2]=${JSON.stringify(plasterTypes)}, isolations[3]=${JSON.stringify(isolTypes)}, ceiling[0]=${String(pcType)}`);
  if (!plasterTypes.includes("plaster_visual") || !isolTypes.includes("isolation_cotton") || pcType !== "plaster_full_ceiling") {
    console.error("записи эксперимента не найдены в ожидаемом виде — СТОП (не снимать чужое)");
    process.exit(1);
  }
  ws.apply("450-experiment-restore", (m: Model) => {
    const rooms2 = (m.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
    const rec = rooms2[rid]!;
    const edgesLen = Array.isArray(rec["edges"]) ? (rec["edges"] as unknown[]).length : 0;
    const ensureArr = (key: string, len: number): Array<Record<string, unknown>> => {
      const arr = Array.isArray(rec[key]) ? [...(rec[key] as Array<Record<string, unknown>>)] : [];
      while (arr.length < len) arr.push({ exist: false });
      return arr;
    };
    const plasters = ensureArr("plasters", edgesLen);
    plasters[eiPlaster] = { exist: false };
    rec["plasters"] = plasters;
    const isol = ensureArr("isolations", edgesLen);
    isol[eiIsolation] = { exist: false };
    rec["isolations"] = isol;
    const poly = (rec["polygon"] ?? []) as Array<{ x: number; y: number }>;
    const pcRest = ensureArr("plasters_ceilings", Math.max(1, Array.isArray(rec["plasters_ceilings"]) ? (rec["plasters_ceilings"] as unknown[]).length : 1));
    pcRest[0] = { exist: false, ...(poly.length >= 3 ? { polygon: poly } : {}) };
    rec["plasters_ceilings"] = pcRest;
    return { ok: true };
  });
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
} finally {
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", exitCode);
process.exit(exitCode);
