// 495 — живая проба инструментов стяжки floor_cap_set/floor_cap_remove (этап 495).
// Канон 419/425/450/462: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-495.json
// (fail-closed, WRITE_BACKUP=1 только в прогоне 1, не перезаписывается; общий с
// эталонной пробой 495), readonlyGuard/assertUnchanged READONLY перед каждой
// записью (guardedSave) и в конце, restore — по снимку затронутых слотов
// (caps комнаты целиком), решение о восстановительной записи — по НЕЗАВИСИМО
// перечитанной серверной модели (462 D), итоговый канон-дифф vs бэкап —
// допуск 488 (*_slopes-заглушки ≤16 и projection предметов воды). ≤2 прогонов.
// Сценарий: project_open → гард ПУСТОЙ ЦЕЛИ (в комнате пробы нет живых записей
// caps — иначе отказ ДО любой записи) → снимок слотов caps комнаты целиком →
// журнал ID (ответы floor_cap_set) до каждого save →
//   1) floor_cap_set cap_wet (умолчание) → save → reopen → независимый loadModel:
//      запись жива (type cap_wet, height 8 см);
//   2) floor_cap_set cap_halfwet thickness_mm=65 → save → reopen (height 6.5);
//   3) floor_cap_set cap_finish → save → reopen (finish=1, тип/толщина целы —
//      комбинированная стяжка, как клик бандла);
//   4) floor_cap_remove (все зоны) → save → reopen (живых записей нет);
// восстановление: вернуть снимок слотов caps комнаты → save → независимое
// чтение: слоты == снимку, канон-дифф vs бэкап. verified!==true — СТОП следующих
// apply и переход к восстановлению (459 п.3).
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/495-cap-live.ts run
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
import { canonDiffStrict } from "./probe-canon.ts";
import type { Model } from "../../src/model/types.ts";
import type { Workspace } from "../../src/workspace.ts";
import { assertEditorPlanMatch, assertTargetPair, finalExitCode, guardedSave, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-495.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "495-cap-live", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 300)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона>");
  process.exit(1);
}
// журнал ID (до записи): id записей стяжки из ответов floor_cap_set
const journalPath = (n: number): string => join(TMP, `495-captured-live-${runN}-${n}.json`);
let journalN = 0;
while (existsSync(journalPath(journalN))) journalN++;
const JOURNAL = journalPath(journalN);
type Journal = { cap_ids: string[] };
let journal: Journal = { cap_ids: [] };
const journalWrite = (): void => writeFileSync(JOURNAL, JSON.stringify(journal, null, 1) + "\n");

let exitCode = 0;
let finalChanged = false;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const editorOf = (): ReturnType<Workspace["editorOrNull"]> | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => ReturnType<Workspace["editorOrNull"]> } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** Живые записи caps комнаты (независимое чтение сырой модели). */
function liveCaps(m: Model, rid: string): Array<Record<string, unknown>> {
  const room = ((m.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  const arr = Array.isArray(room?.["caps"]) ? room!["caps"] as Array<Record<string, unknown>> : [];
  return arr.filter((e) => e && e["exist"] === true);
}

/** Неопределённый результат save (verified!==true, 459 п.3): следующих apply
 *  не запускать, перейти к восстановлению и сверке. */
class SaveUncertainError extends Error {}

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
// комната пробы и снимок слотов объявлены до try: восстановление при частичном
// выполнении (catch) идёт по ТОЙ ЖЕ комнате и ТОМУ ЖЕ снимку (459 п.2)
let probeRid = "";
let snap: { present: boolean; slots: Array<Record<string, unknown>> | null } | undefined;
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

  // ---------- комната пробы: наибольшая не-balcony с ПУСТОЙ целью (caps) ----------
  const candidates: { rid: string; area: number }[] = [];
  for (const [rid, r] of Object.entries((bm.rooms2 ?? {}) as Record<string, Record<string, unknown>>)) {
    if (r["role"] === "balcony") continue;
    const poly = r["polygon"] as Array<{ x: number; y: number }> | undefined;
    if (!poly || poly.length < 3) continue;
    const caps = Array.isArray(r["caps"]) ? r["caps"] as Array<Record<string, unknown>> : [];
    if (caps.some((e) => e && e["exist"] === true)) continue; // гард пустой цели по бэкапу
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    candidates.push({ rid, area: Math.abs(area) / 2 });
  }
  candidates.sort((a, b) => b.area - a.area);
  if (candidates.length === 0) throw new Error("в бэкапе нет комнаты без живых записей стяжки — СТОП до записи");
  const rid = candidates[0]!.rid;
  probeRid = rid;
  console.log(`комната пробы выбрана (id только в журнале ${JOURNAL.split("/").pop()}), площадь см²: ${Math.round(candidates[0]!.area)}`);

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");

  // ---------- сопоставление бэкапа и текущего состояния до первой записи ----------
  const current: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const curSame = sig(current.model) === sig(bm);
  check(curSame, `сопоставление до записи: текущее состояние dev-объекта == бэкап (${curSame ? "OK" : "РАСХОЖДЕНИЕ"})`);
  if (!curSame) throw new Error("dev-объект не совпадает с бэкапом до первой записи — СТОП (пустые цели не гарантированы)");

  const ws = wsOf();
  if (!ws) throw new Error("workspace не открыт");
  const wsRoom = (((ws.model as Model).rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
  if (!wsRoom) throw new Error("комната пробы не найдена в рабочей модели — СТОП");

  // гард ПУСТОЙ ЦЕЛИ в рабочей модели (двойной, по бэкапу и рабочей копии)
  const guardEmpty = (src: Model, label: string): void => {
    const live = liveCaps(src, rid);
    if (live.length > 0) {
      throw new Error(`${label}: комната пробы не пуста — живых записей caps ${live.length} — СТОП до записи`);
    }
  };
  guardEmpty(bm, "бэкап");
  guardEmpty(ws.model as Model, "рабочая модель");
  check(true, "гард пустой цели: живых записей стяжки нет (бэкап и рабочая модель)");

  // снимок слотов caps КОМНАТЫ до записи (целиком, включая заглушки с их
  // pc/polygon — восстановление возвращает слоты ЭТОЙ комнаты целиком, 459 п.2)
  const rawCaps = Array.isArray(wsRoom["caps"]) ? structuredClone(wsRoom["caps"] as Array<Record<string, unknown>>) : null;
  snap = { present: rawCaps !== null, slots: rawCaps };
  writeFileSync(join(TMP, `495-live-snapshot-${runN}.json`), JSON.stringify(snap, null, 1) + "\n");
  const snapDesc = snap.slots ? `array:${snap.slots.length}` : "<отсутствовал>";
  check(true, `снимок слотов caps комнаты до записи: ${snapDesc} (в файле пробы, вне git)`);

  const savePhase = async (tag: string): Promise<void> => {
    const s = await guardedSave(roGuard!, async () => call("project_save", {}))(tag) as { verified?: boolean };
    if (s["verified"] !== true) {
      check(false, `save (${tag}): verified=${String(s["verified"])} — результат не определён, следующие apply не запускаются`);
      throw new SaveUncertainError(`save (${tag}): verified=${String(s["verified"])}`);
    }
    check(true, `save (${tag}): verified=true`);
  };
  const reopen = async (): Promise<LoadedModel> => {
    await delay(5500);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    return loadModel(ctx.session(), ids.objectId, ids.planId);
  };

  // ---------- 1: cap_wet (умолчание толщины) ----------
  let res = await call("floor_cap_set", { room_id: rid, kind: "cap_wet" }) as { cap_id?: string; zone_index?: number };
  check(typeof res["cap_id"] === "string" && res["cap_id"] !== "", `floor_cap_set cap_wet: запись создана (id в журнале), zone_index ${String(res["zone_index"])}`);
  journal.cap_ids.push(String(res["cap_id"]));
  journalWrite();
  await savePhase("cap_wet");
  let got = await reopen();
  let live = liveCaps(got.model as Model, rid);
  check(live.length === 1 && live[0]!["type"] === "cap_wet" && Number(live[0]!["height"]) === 8,
    `reopen + независимый loadModel: запись жива (type=${String(live[0]?.["type"])}, height=${String(live[0]?.["height"])} см = 80 мм)`);

  // ---------- 2: cap_halfwet thickness_mm=65 ----------
  res = await call("floor_cap_set", { room_id: rid, kind: "cap_halfwet", thickness_mm: 65 }) as { cap_id?: string };
  journal.cap_ids.push(String(res["cap_id"] ?? ""));
  journalWrite();
  await savePhase("cap_halfwet:65");
  got = await reopen();
  live = liveCaps(got.model as Model, rid);
  check(live.length === 1 && live[0]!["type"] === "cap_halfwet" && Number(live[0]!["height"]) === 6.5,
    `запись обновлена на месте (type=${String(live[0]?.["type"])}, height=${String(live[0]?.["height"])} см = 65 мм)`);

  // ---------- 3: cap_finish поверх (комбинированная, как клик бандла) ----------
  res = await call("floor_cap_set", { room_id: rid, kind: "cap_finish" }) as { cap_id?: string };
  journal.cap_ids.push(String(res["cap_id"] ?? ""));
  journalWrite();
  await savePhase("cap_finish");
  got = await reopen();
  live = liveCaps(got.model as Model, rid);
  check(live.length === 1 && live[0]!["finish"] === 1 && live[0]!["type"] === "cap_halfwet" && Number(live[0]!["height"]) === 6.5,
    `cap_finish добавил финиш (finish=${String(live[0]?.["finish"])}, type/height целы: ${String(live[0]?.["type"])}/${String(live[0]?.["height"])})`);

  // ---------- 4: floor_cap_remove (все зоны) ----------
  const rm = await call("floor_cap_remove", { room_id: rid }) as { removed?: number };
  check(rm["removed"] === 1, `floor_cap_remove: снято записей ${String(rm["removed"])}`);
  await savePhase("remove");
  got = await reopen();
  live = liveCaps(got.model as Model, rid);
  check(live.length === 0, `reopen + независимый loadModel: живых записей стяжки нет (${live.length})`);

  // ---------- восстановление: вернуть снимок слотов caps (462 D — по серверной модели) ----------
  const serverNow: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const serverRoom = ((serverNow.model["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? {};
  const serverCaps = Array.isArray(serverRoom["caps"]) ? serverRoom["caps"] as Array<Record<string, unknown>> : null;
  const serverSame = JSON.stringify(serverCaps) === JSON.stringify(snap!.slots);
  check(serverSame, "сервер перед restore: слоты caps комнаты == снимку (решение по независимой серверной модели)");
  if (!serverSame) {
    const touched = ws.apply("495-cap-live-restore", (m: Model) => {
      const room = ((m.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[rid];
      if (!room) throw new Error("комната пробы исчезла из рабочей модели — restore невозможен");
      if (snap!.slots === null) delete room["caps"];
      else room["caps"] = structuredClone(snap!.slots);
      return true;
    });
    check(touched, "восстановление по снимку слотов caps комнаты");
    await savePhase("restore");
    const got2 = await reopen();
    const room2 = ((got2.model["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)[rid] ?? {};
    const caps2 = Array.isArray(room2["caps"]) ? room2["caps"] as Array<Record<string, unknown>> : null;
    check(JSON.stringify(caps2) === JSON.stringify(snap!.slots), "после restore-save: серверные слоты caps == снимку");
  }

  // ---------- итоговый канон-дифф vs бэкап (допуск 488) ----------
  const finalState: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diff = canonDiffStrict(canon(bm), canon(finalState.model as Model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных ${diff.slopes}, projection ${diff.projections}, иных путей ${diff.other.length}`);
  check(diff.other.length === 0, `канон-дифф: иного (не скаты/projection) нет${diff.other.length > 0 ? `: ${diff.other.slice(0, 5).join("; ")}` : ""}`);
  check(diff.slopes <= 16, `канон-дифф: скатных заглушек ${diff.slopes} (допуск ≤ 16)`);
} catch (e) {
  const msg = String((e as Error).message).slice(0, 300);
  console.error(`ERROR: ${e instanceof SaveUncertainError ? "SAVE_UNCERTAIN" : "ERROR"}: ${msg}`);
  if (!(e instanceof SaveUncertainError)) exitCode = 1;
  // catch: решение о восстановительной записи — по НЕЗАВИСИМО перечитанной
  // серверной модели (462 D): если сервер отличается от снимка — restore + save
  try {
    const ids = probeWriteEnv();
    if (probeRid && snap) {
      const server: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const room = ((server.model["rooms2"] ?? {}) as Record<string, Record<string, unknown>>)[probeRid] ?? {};
      const caps = Array.isArray(room["caps"]) ? room["caps"] as Array<Record<string, unknown>> : null;
      const same = JSON.stringify(caps) === JSON.stringify(snap.slots);
      console.error(`sig (catch): слоты caps комнаты vs снимок: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
      if (!same) {
        const ws = wsOf();
        if (ws) {
          ws.apply("495-cap-live-restore", (m: Model) => {
            const r = ((m.rooms2 ?? {}) as Record<string, Record<string, unknown>>)[probeRid];
            if (!r) throw new Error("комната пробы исчезла — restore невозможен");
            if (snap!.slots === null) delete r["caps"];
            else r["caps"] = structuredClone(snap!.slots);
            return true;
          });
          const s = await call("project_save", {}) as { verified?: boolean };
          console.error(`catch: restore-save verified=${String(s["verified"])}`);
        }
      }
    }
  } catch (ce) { console.error("catch-restore не удался:", String((ce as Error).message).slice(0, 200)); exitCode = 1; }
} finally {
  try {
    if (roGuard !== null) finalChanged = await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", finalExitCode(exitCode, finalChanged));
process.exit(finalExitCode(exitCode, finalChanged));
