// 450, шаг 1 — эксперимент «запись попадает в save-модель» (вариант (б) из 430 п.1):
// живая запись DecorLiningBase пишется ПРЯМО в рабочую модель MCP (workspace.apply →
// host.model), затем штатный project_save (normalize редактора внутри), независимый
// loadModel — запись жива на сервере? Формат записи — эталон живого клика 430d
// (tests/fixtures/ui-ref-plaster-visual.json): plasters[i] = {exist:true, parts:{id:
// {id,type,layer,line,line_wall,distance}}}; потолок — plasters_ceilings[0] =
// {exist:true,id,type,pc,polygon} (PlasterCeiling.serialize, бандл 769).
// Проверяются все три формы: plaster_visual (ребро), plaster_full_ceiling (потолок),
// isolation_cotton (ребро). Затем восстановление: записи снимаются ({exist:false}),
// save, канон-дифф против бэкапа — допуск: только заглушки *_slopes {exist:false}
// (решение координатора 430). Бэкап fail-closed: КОРНЕВОЙ
// .orca-reports/backup-<dev>-450.json (прогон 1 с REMPLANNER_PROBE_WRITE_BACKUP=1,
// не перезаписывается). Контрольный проект — readonlyGuard (канон 425).
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/450-plaster-save-experiment.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { assertEditorPlanMatch, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-450.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 40 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "450-plaster-save-experiment", version: "0.0.0" });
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
const editorOf = (): NonNullable<ReturnType<Workspace["editorOrNull"]>> | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;

/** Канон-дифф моделей (как 430-sig-diff, но по канону probe-sig): список путей
 *  «до → после». Возвращает [все, кроме-slopes] списки путей. */
function canonDiff(before: unknown, after: unknown): { all: string[]; other: string[] } {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string, depth = 0): void => {
    const as = JSON.stringify(a), bs = JSON.stringify(b);
    if (as === bs) return;
    if (depth >= 6) { out.push(`${path}: BEFORE=${as?.slice(0, 100)} AFTER=${bs?.slice(0, 100)}`); return; }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) out.push(`${path}: len ${a.length} → ${b.length}`);
      const n = Math.max(a.length, b.length);
      for (let i = 0; i < n; i++) walk(a[i], b[i], `${path}[${i}]`, depth + 1);
      return;
    }
    if (a && b && typeof a === "object" && typeof b === "object") {
      const keys = [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort();
      for (const k of keys) walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
      return;
    }
    out.push(`${path}: BEFORE=${String(as).slice(0, 100)} AFTER=${String(bs).slice(0, 100)}`);
  };
  walk(canon(structuredClone(before)), canon(structuredClone(after)), "$");
  // заглушки скатов — производные {exist:false} (решение координатора 430)
  const slopes = out.filter((l) => l.includes("_slopes"));
  const other = out.filter((l) => !l.includes("_slopes"));
  return { all: out, other, slopesLen: slopes.length } as { all: string[]; other: string[]; slopesLen: number };
}

/** Комната съёма: наибольшая не-balcony с полигоном (как 430b). */
function chooseRoom(model: Model): { rid: string; rec: Record<string, unknown> } {
  const rooms = (model.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
  let best: { rid: string; rec: Record<string, unknown>; area: number } | null = null;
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
    if (!best || area > best.area) best = { rid, rec: r, area };
  }
  if (!best) throw new Error("в модели нет комнаты с полигоном — эксперимент невозможен, СТОП до записи");
  return { rid: best.rid, rec: best.rec };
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

  // открытие dev-объекта — только закоммиченной пробой, редактор нужен для normalize
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");
  const ws = wsOf();
  if (!ws) throw new Error("workspace не открыт — инъекция в рабочую модель невозможна");
  const wsModel = ws.model;
  const { rid, rec: room } = chooseRoom(wsModel);
  const edges = Array.isArray(room["edges"]) ? room["edges"] as Array<{ p1?: { x: number; y: number }; p2?: { x: number; y: number }; pid?: string; length?: number }> : [];
  if (edges.length < 2) throw new Error(`у комнаты меньше 2 рёбер — эксперимент невозможен`);
  // два разных ребра: самое длинное — штукатурка, следующее — изоляция
  const order = edges.map((e, i) => ({ i, len: e.p1 && e.p2 ? Math.hypot(e.p2.x - e.p1.x, e.p2.y - e.p1.y) : 0 }))
    .sort((a, b) => b.len - a.len);
  const eiPlaster = order[0]!.i;
  const eiIsolation = order.find((o) => o.i !== eiPlaster && o.len > 50)!.i;
  console.log(`комната съёма: (id только в журнале пробы), рёбра: plaster=${eiPlaster}, isolation=${eiIsolation}, всего рёбер ${edges.length}`);
  const edgeOf = (i: number): { p1: { x: number; y: number }; p2: { x: number; y: number } } => {
    const e = edges[i]!;
    if (!e.p1 || !e.p2) throw new Error(`ребро ${i} без координат`);
    return { p1: { ...e.p1 }, p2: { ...e.p2 } };
  };
  const distOf = (l: { p1: { x: number; y: number }; p2: { x: number; y: number } }): number =>
    Math.round(Math.hypot(l.p2.x - l.p1.x, l.p2.y - l.p1.y) * 10) / 10;

  // ---------- инъекция трёх форм записей в рабочую модель (вариант (б)) ----------
  const partId1 = "_x450pl1";
  const partId2 = "_x450is1";
  const ceilId = "_x450pc1";
  const plasterLine = edgeOf(eiPlaster);
  const isolationLine = edgeOf(eiIsolation);
  const poly = (room["polygon"] ?? []) as Array<{ x: number; y: number }>;
  const pc = (room["pc"] ?? poly[0]) as { x: number; y: number } | undefined;
  const injected = ws.apply("450-experiment", (m: Model) => {
    const rooms = (m.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
    const r = rooms[rid]!;
    const ensureArr = (key: string, len: number): Array<Record<string, unknown>> => {
      const arr = Array.isArray(r[key]) ? [...(r[key] as Array<Record<string, unknown>>)] : [];
      while (arr.length < len) arr.push({ exist: false });
      return arr;
    };
    const plasters = ensureArr("plasters", edges.length);
    plasters[eiPlaster] = {
      exist: true,
      parts: {
        [partId1]: {
          id: partId1, type: "plaster_visual", layer: 1,
          line: { p1: { ...plasterLine.p1 }, p2: { ...plasterLine.p2 } },
          line_wall: { p1: { ...plasterLine.p1 }, p2: { ...plasterLine.p2 } },
          distance: distOf(plasterLine),
        },
      },
    };
    r["plasters"] = plasters;
    const isol = ensureArr("isolations", edges.length);
    isol[eiIsolation] = {
      exist: true,
      parts: {
        [partId2]: {
          id: partId2, type: "isolation_cotton", layer: 1,
          line: { p1: { ...isolationLine.p1 }, p2: { ...isolationLine.p2 } },
          line_wall: { p1: { ...isolationLine.p1 }, p2: { ...isolationLine.p2 } },
          distance: distOf(isolationLine),
        },
      },
    };
    r["isolations"] = isol;
    // потолок: plasters_ceilings[0] = {exist, id, type, pc, polygon} (PlasterCeiling.serialize)
    const pcArr = ensureArr("plasters_ceilings", 1);
    pcArr[0] = {
      exist: true,
      id: ceilId,
      type: "plaster_full_ceiling",
      ...(pc ? { pc: { x: pc.x, y: pc.y } } : {}),
      ...(poly.length >= 3 ? { polygon: poly.map((p) => ({ x: p.x, y: p.y })) } : {}),
    };
    r["plasters_ceilings"] = pcArr;
    return { ok: true };
  });
  console.log("инъекция:", JSON.stringify(injected));

  // sanity: рабочая модель несёт записи
  const afterInject = ws.model as Model;
  const recAfterInject = ((afterInject.rooms2 ?? {})[rid] ?? {}) as Record<string, unknown>;
  const plastersArr = (recAfterInject["plasters"] ?? []) as Array<Record<string, unknown>>;
  const isolArr = (recAfterInject["isolations"] ?? {}) as unknown as Array<Record<string, unknown>>;
  check((plastersArr[eiPlaster] as Record<string, unknown> | undefined)?.["exist"] === true, "инъекция: plasters[ребро] exist:true в рабочей модели");
  check((isolArr[eiIsolation] as Record<string, unknown> | undefined)?.["exist"] === true, "инъекция: isolations[ребро] exist:true в рабочей модели");
  const pcArr = (recAfterInject["plasters_ceilings"] ?? []) as Array<Record<string, unknown>>;
  check((pcArr[0] as Record<string, unknown> | undefined)?.["exist"] === true, "инъекция: plasters_ceilings[0] exist:true в рабочей модели");

  // ---------- project_save (normalize редактора внутри) ----------
  await roGuard.assertUnchanged("save:1");
  const s1 = await call("project_save", {}) as { verified?: boolean; warnings?: string[] };
  console.log(`save 1: verified=${String(s1["verified"])} warnings=${JSON.stringify(s1["warnings"] ?? [])}`);
  if (!s1["verified"]) throw new Error("save 1 не verified — записи не дошли до save-модели (вариант (б) НЕ работает)");
  await delay(5500);

  // ---------- независимый loadModel: записи живы на сервере? ----------
  const got1: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const srvRooms = (((got1.model as Model).rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? {};
  const srvPlast = (srvRooms["plasters"] ?? []) as Array<Record<string, unknown>>;
  const srvIsol = (srvRooms["isolations"] ?? []) as Array<Record<string, unknown>>;
  const srvPc = (srvRooms["plasters_ceilings"] ?? []) as Array<Record<string, unknown>>;
  const alive = (arr: Array<Record<string, unknown>>, i: number): boolean =>
    (arr[i] as Record<string, unknown> | undefined)?.["exist"] === true &&
    Object.keys(((arr[i] as Record<string, unknown>)["parts"] ?? {}) as Record<string, unknown>).length > 0;
  check(alive(srvPlast, eiPlaster), `plaster_visual: запись жива после save (независимый loadModel): ${JSON.stringify(srvPlast[eiPlaster] ?? null).slice(0, 300)}`);
  check(alive(srvIsol, eiIsolation), `isolation_cotton: запись жива после save (независимый loadModel): ${JSON.stringify(srvIsol[eiIsolation] ?? null).slice(0, 300)}`);
  check((srvPc[0] as Record<string, unknown> | undefined)?.["exist"] === true, `plaster_full_ceiling: запись жива после save (независимый loadModel): ${JSON.stringify(srvPc[0] ?? null).slice(0, 300)}`);

  // ---------- reopen: записи переживают повторное открытие редактором ----------
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  const ws2 = wsOf();
  if (!ws2) throw new Error("workspace не открыт после reopen");
  const reRooms = (((ws2.model as Model).rooms2 ?? {})[rid] ?? {}) as Record<string, unknown>;
  const rePlast = (reRooms["plasters"] ?? []) as Array<Record<string, unknown>>;
  const reIsol = (reRooms["isolations"] ?? []) as Array<Record<string, unknown>>;
  const rePc = (reRooms["plasters_ceilings"] ?? []) as Array<Record<string, unknown>>;
  check(alive(rePlast as Array<Record<string, unknown>>, eiPlaster), "reopen: plasters запись жива в рабочей модели");
  check(alive(reIsol, eiIsolation), "reopen: isolations запись жива в рабочей модели");
  check((rePc[0] as Record<string, unknown> | undefined)?.["exist"] === true, "reopen: plasters_ceilings запись жива в рабочей модели");
  const dumpPath = join(TMP, `450-experiment-working-${runN}.json`);
  writeFileSync(dumpPath, JSON.stringify({ [rid]: reRooms }, null, 1) + "\n");
  console.log("рабочая модель комнаты после reopen:", dumpPath);

  // ---------- восстановление: записи снимаются, save, канон-дифф ----------
  ws2.apply("450-experiment-restore", (m: Model) => {
    const rooms = (m.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
    const r = rooms[rid]!;
    const edgesLen = Array.isArray(r["edges"]) ? (r["edges"] as unknown[]).length : 0;
    const ensureArr = (key: string, len: number): Array<Record<string, unknown>> => {
      const arr = Array.isArray(r[key]) ? [...(r[key] as Array<Record<string, unknown>>)] : [];
      while (arr.length < len) arr.push({ exist: false });
      return arr;
    };
    const plasters = ensureArr("plasters", edgesLen);
    plasters[eiPlaster] = { exist: false };
    r["plasters"] = plasters;
    const isol = ensureArr("isolations", edgesLen);
    isol[eiIsolation] = { exist: false };
    r["isolations"] = isol;
    const pcArr = ensureArr("plasters_ceilings", Math.max(1, Array.isArray(r["plasters_ceilings"]) ? (r["plasters_ceilings"] as unknown[]).length : 1));
    pcArr[0] = { exist: false, ...(poly.length >= 3 ? { polygon: poly } : {}) };
    r["plasters_ceilings"] = pcArr;
    return { ok: true };
  });
  await roGuard.assertUnchanged("save:restore");
  const s2 = await call("project_save", {}) as { verified?: boolean };
  console.log(`save restore: verified=${String(s2["verified"])}`);
  if (!s2["verified"]) throw new Error("save restore не verified — требуется ручной разбор");
  await delay(5500);
  const got2: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const same = sig(got2.model) === sig(bm);
  check(same, `sig (итог) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) {
    const d = canonDiff(bm, got2.model);
    console.log(`канон-дифф: всего ${d.all.length}, кроме скатов ${d.other.length}, скатов ${d.all.length - d.other.length}`);
    for (const line of d.other.slice(0, 20)) console.log("  ДРУГОЕ:", line);
    writeFileSync(join(TMP, `450-experiment-canon-diff-${runN}.json`), JSON.stringify(d.all, null, 1) + "\n");
    // допуск: только скатные заглушки {exist:false}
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
      const same = sig(after.model) === sig(bm);
      console.error("sig (catch) vs backup:", same ? "OK" : "РАСХОЖДЕНИЕ");
      if (!same) {
        const d = canonDiff(bm, after.model);
        console.error(`канон-дифф (catch): всего ${d.all.length}, кроме скатов ${d.other.length}`);
        for (const line of d.other.slice(0, 10)) console.error("  ДРУГОЕ:", line);
      }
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

