// 450 — живая проба инструментов штукатурки и изоляции (этап 450, план 430 п.1).
// Канон 419/425/427: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-450.json
// (fail-closed, WRITE_BACKUP=1 только в прогоне 1, не перезаписывается),
// readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// restore в конце, итоговый sig == бэкап (допуск: только заглушки *_slopes
// {exist:false} — решение координатора 430). ≤2 прогонов (RUN_N).
// Сценарий (упрощение по решению координатора 459 — вместо учёта ID записей):
// project_open → сопоставление бэкапа и текущего состояния → гард ПУСТОЙ КОМНАТЫ
// (все контейнеры plasters/isolations/plasters_ceilings/isolations_ceilings и
// скаты *_slopes без живых и коротких записей exist:true, включая потолочные
// зоны exist:true без id — иначе отказ ДО любой записи, EXIT≠0) → снимок слотов
// комнаты ЦЕЛИКОМ (включая пустые зоны с их pc/polygon) → для 1 комнаты:
// room_plaster_apply plaster_visual (scope=wall) → save → reopen → независимый
// loadModel (записи живы — комната была пуста, любая запись в комнате наша) →
// room_plaster_apply plaster_full_ceiling (scope=room) → save → reopen →
// room_isolation_apply isolation_cotton (scope=wall) → save → reopen →
// восстановление = вернуть снимок слотов ЭТОЙ комнаты целиком → save →
// независимое чтение: отсутствие КАЖДОГО своего ID (follow-up 456), комната
// пуста, канон-дифф vs бэкап. Неопределённый результат save (verified!==true) —
// СТОП следующих apply, переход к восстановлению и сверке (459 п.3); save в
// catch — только при фактическом остатке пробы НА СЕРВЕРЕ (ревью 462 D:
// решение по независимо перечитанной серверной модели, не по локальной
// копии — штатный restore мог вернуть локальные слоты при упавшем до записи
// save); скаты *_slopes не восстанавливаются, sig — с допуском скатов
// (ревью 462 E: производные заглушки пересоздаёт редактор).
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
  aliveIdSet, aliveIdsOf, roomLiningProblems, restoreRoomSnapshot,
  restoreTouchedOnServer, snapshotPresent, snapshotRoomLinings,
  type LiningKey, type RoomLiningSnapshot,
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

/** E (ревью 462): словари скатов *_slopes не восстанавливаются — производные
 *  заглушки {exist:false} пересоздаёт редактор при restore/open с новыми
 *  ключами. Итоговая сверка sig идёт БЕЗ словарей скатов обеих моделей (допуск
 *  16 скатных заглушек бэкапа-450); живые скаты exist:true ловит итоговый
 *  гард roomLiningProblems, а не sig. */
function sigNoSlopes(m: Model): string {
  const c = structuredClone(m) as Model;
  for (const key of ["rooms1", "rooms2"] as const) {
    const map = (c[key] ?? {}) as Record<string, Record<string, unknown>>;
    for (const room of Object.values(map)) {
      delete room["plasters_slopes"];
      delete room["isolations_slopes"];
    }
  }
  return sig(c);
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

/** Неопределённый результат save (verified!==true, 459 п.3): следующих apply
 *  не запускать, перейти к восстановлению и сверке. */
class SaveUncertainError extends Error {}

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
// комната пробы и снимок слотов объявлены до try: восстановление при частичном
// выполнении (catch) идёт по ТОЙ ЖЕ подтверждённой комнате и ТОМУ ЖЕ снимку
// (459 п.2 — одинаковые план и комната на штатном пути и в catch)
let probeRid = "";
let snap: RoomLiningSnapshot | undefined;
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

  // детерминированный выбор комнаты по бэкапу; та же комната используется и в
  // catch (probeRid до try), подтверждается в рабочей модели после открытия
  const { rid, wallA } = chooseRoom(bm);
  probeRid = rid;
  console.log(`комната пробы: (id только в журнале пробы), стена apply: (id сайта только в журнале)`);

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
  const wsEdges = Array.isArray(wsRoom["edges"]) ? wsRoom["edges"] as Array<{ pid?: string }> : [];
  if (!wsEdges.some((e) => e.pid === wallA)) throw new Error("ребро стены apply не найдено в рабочей модели — СТОП");

  // гард ПУСТОЙ КОМНАТЫ (459 п.2): до ЛЮБОЙ записи во всей комнате — все четыре
  // контейнера и скаты *_slopes — не должно быть живых и коротких записей
  // exist:true (включая потолочные зоны exist:true без id). Иначе — отказ до
  // записи, EXIT≠0 (восстановление по снимку не нужно — снимка ещё нет).
  const guardEmptyRoom = (src: Model, label: string): void => {
    const problems = roomLiningProblems(src, rid);
    if (problems.length > 0) {
      throw new Error(
        `${label}: комната пробы не пуста — писать нельзя (${problems.join("; ")}) — СТОП до записи`,
      );
    }
  };
  guardEmptyRoom(bm, "бэкап");
  guardEmptyRoom(ws.model as Model, "рабочая модель");
  check(true, "гард пустой комнаты: бэкап и рабочая модель — живых и коротких записей нет (4 контейнера + скаты)");

  // снимок исходных слотов КОМНАТЫ до записи (459 п.2): все контейнеры целиком,
  // включая пустые зоны с их собственными pc/polygon — восстановление возвращает
  // слоты ЭТОЙ комнаты целиком, чужого в комнате нет по гарду
  snap = snapshotRoomLinings(ws.model as Model, rid);
  writeFileSync(join(TMP, `459-snapshot-${runN}.json`), JSON.stringify(snap, null, 1) + "\n");
  const snapDesc = [
    ...Object.entries(snap.values).map(([k, v]) =>
      `${k}=${Array.isArray(v) ? `array:${(v as unknown[]).length}` : `dict:${Object.keys(v as object).length}`}`),
    ...snap.absent.map((k) => `${k}=<отсутствовал>`),
  ].join(", ") || "(пусто)";
  check(snapshotPresent(snap), `снимок слотов комнаты до записи: ${snapDesc} (скаты *_slopes не снимаются — ревью 462 E)`);

  const savePhase = async (tag: string): Promise<void> => {
    await roGuard!.assertUnchanged(`save:${tag}`);
    const s = await call("project_save", {}) as { verified?: boolean };
    if (s["verified"] !== true) {
      // неопределённый результат записи (459 п.3): НЕ запускать следующие apply —
      // переход к восстановлению и сверке (через catch, без новых фаз записи)
      check(false, `save (${tag}): verified=${String(s["verified"])} — результат не определён, следующие apply не запускаются`);
      throw new SaveUncertainError(`save (${tag}): verified=${String(s["verified"])}`);
    }
    check(true, `save (${tag}): verified=true`);
  };
  const reopenAlive = async (key: LiningKey, label: string): Promise<LoadedModel> => {
    await delay(5500);
    await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
    const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    // комната была пуста до пробы (гард) — любая живая запись в контейнере наша
    const alive = aliveIdsOf(got.model as Model, rid, key).size;
    check(alive > 0, `reopen + независимый loadModel: записи пробы живы на сервере (${label}: ${alive} слотов с ID)`);
    return got;
  };

  // ---------- 1: plaster_visual (scope=wall) ----------
  let res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_visual", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_visual (scope=wall): создано частей ${String(res["parts"])}`);
  await savePhase("plaster_visual");
  await reopenAlive("plasters", "plasters");

  // ---------- 2: plaster_full_ceiling (scope=room) ----------
  res = await call("room_plaster_apply", { room_id: rid, kind: "plaster_full_ceiling", scope: "room" }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_plaster_apply plaster_full_ceiling (scope=room): создано ${String(res["parts"])}`);
  await savePhase("plaster_full_ceiling");
  await reopenAlive("plasters_ceilings", "потолочная штукатурка");

  // ---------- 3: isolation_cotton (scope=wall) ----------
  res = await call("room_isolation_apply", { room_id: rid, kind: "isolation_cotton", scope: "wall", wall_id: wallA }) as { parts?: number };
  check((res["parts"] ?? 0) >= 1, `room_isolation_apply isolation_cotton (scope=wall): создано частей ${String(res["parts"])}`);
  await savePhase("isolation_cotton");
  const got3 = await reopenAlive("isolations", "изоляция");

  // все свои ID до восстановления (follow-up 456: дальше — отсутствие КАЖДОГО;
  // комната была пуста до пробы — все живые ID в комнате наши)
  const ourIds = [...aliveIdSet(got3.model as Model, rid)];

  // ---------- восстановление: вернуть снимок слотов КОМНАТЫ целиком (459 п.2) ----------
  // D (ревью 462): решение о восстановительной записи — по НЕЗАВИСИМО
  // перечитанной серверной модели (сравнение с исходным снимком), а не по
  // локальной копии: если restore-save упал до записи, локальные слоты уже
  // возвращены (touched=0), а сервер содержит результаты apply.
  const restorePhase = async (tag: string): Promise<void> => {
    const server: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const serverTouched = restoreTouchedOnServer(server.model as Model, rid, snap!);
    check(serverTouched > 0, `сервер перед restore: контейнеров с остатком пробы ${serverTouched} (решение по серверной модели)`);
    if (serverTouched === 0) {
      console.log("restore-save не выполняется: сервер уже соответствует снимку");
      return;
    }
    const touched = ws.apply("450-restore-own", (m: Model) => restoreRoomSnapshot(m, rid, snap!));
    check(touched > 0, `восстановление по снимку слотов комнаты: контейнеров с правками ${touched}`);
    await savePhase(tag);
    // после записи — независимая сверка результата (D)
    await delay(5500);
    const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    check(restoreTouchedOnServer(after.model as Model, rid, snap!) === 0,
      "сервер после restore соответствует снимку (независимое чтение)");
  };
  await restorePhase("restore");

  await delay(5500);
  const gotFinal: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  // follow-up 456: отсутствие КАЖДОГО своего ID после remove — не отрицание «все живы»
  const finalSet = aliveIdSet(gotFinal.model as Model, rid);
  const leftover = ourIds.filter((id) => finalSet.has(id));
  check(leftover.length === 0,
    `отсутствие КАЖДОГО своего ID после remove (${ourIds.length} ID; остаток ${leftover.length}${leftover.length > 0 ? ": " + leftover.slice(0, 10).join(",") : ""})`);
  check(roomLiningProblems(gotFinal.model as Model, rid).length === 0,
    "комната после восстановления пуста (все 4 контейнера и скаты — без живых и коротких записей)");
  // E (ревью 462): sig — без словарей скатов *_slopes (производные, не
  // восстанавливаются); живые скаты ловит проверка roomLiningProblems выше
  const same = sigNoSlopes(gotFinal.model as Model) === sigNoSlopes(bm);
  check(same, `sig (итог, без *_slopes — допуск 16 скатных заглушек) vs backup: ${same ? "OK" : "РАСХОЖДЕНИЕ"}`);
  if (!same) {
    const d = canonDiffOther(bm, gotFinal.model);
    console.log(`канон-дифф: всего ${d.all}, кроме скатов ${d.other.length}`);
    for (const line of d.other.slice(0, 20)) console.log("  ДРУГОЕ:", line);
    writeFileSync(join(TMP, `450-canon-diff-${runN}.json`), JSON.stringify(d.other, null, 1) + "\n");
    check(d.other.length === 0, `канон-дифф: кроме скатов расхождений нет (${d.other.length})`);
  }
  // негативная живая проверка remove: после восстановления снимать нечего — отказ,
  // модель не меняется (комната пуста по проверке выше)
  let refused = false;
  try { await call("room_plaster_remove", { room_id: rid, scope: "room" }); }
  catch (e) { refused = String((e as Error).message).includes("нет штукатурки"); }
  check(refused, "room_plaster_remove после восстановления — отказ (снимать нечего)");
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 400));
  exitCode = 1;
  try {
    // восстановление при частичном выполнении — по ТОЙ ЖЕ комнате (probeRid) и
    // ТОМУ ЖЕ снимку слотов (459 п.2). D (ревью 462): план перечитывается в
    // рабочую копию (project_open) и решение о записи принимается по СЕРВЕРНОЙ
    // модели (restoreTouchedOnServer), а не по локальной: штатный restore мог
    // уже вернуть локальные слоты (touched=0) при save, упавшем до записи, —
    // сервер тогда всё ещё содержит результаты apply, и запись восстановления
    // ОБЯЗАТЕЛЬНА. save — только при фактическом остатке пробы на сервере.
    if (snap !== undefined && probeRid !== "") {
      const restoreSnap = snap; // сужение для замыкания apply (strict)
      const ids = probeWriteEnv();
      await call("project_open", { object_id: ids.objectId, plan_id: ids.planId }).catch(() => {});
      const server: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const serverTouched = restoreTouchedOnServer(server.model as Model, probeRid, restoreSnap);
      console.error(`restore (catch): на сервере контейнеров с остатком пробы ${serverTouched}`);
      if (serverTouched > 0) {
        const w = wsOf();
        if (!w) throw new Error("workspace не открыт — восстановление невозможно");
        const touched = w.apply("450-restore-own", (m: Model) => restoreRoomSnapshot(m, probeRid, restoreSnap));
        console.error(`restore (catch, та же комната): контейнеров с правками ${touched}`);
        if (roGuard !== null) await roGuard.assertUnchanged("save:restore-catch");
        const s = await call("project_save", {}) as { verified?: boolean };
        console.error(`save (restore-catch): verified=${String(s["verified"])}`);
        await delay(5500);
        const after: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
        console.error(`сервер после catch-restore соответствует снимку: ${restoreTouchedOnServer(after.model as Model, probeRid, restoreSnap) === 0 ? "да" : "НЕТ"}`);
      } else {
        console.error("save (catch) НЕ выполняется: остатка пробы на сервере нет");
      }
    } else {
      console.error("restore (catch): снимка нет (ошибка до записи) — восстановление не требуется");
    }
  } catch (re) { console.error("restore (catch) НЕ УДАЛСЯ:", String((re as Error).message).slice(0, 250)); }
  try {
    // после восстановления — независимое чтение и sig (459 п.3; E — без скатов)
    const ids = probeWriteEnv();
    const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const backupPath = backupPathOf(ids.objectId);
    if (existsSync(backupPath)) {
      const bm = (JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model as Model;
      console.error("sig (catch, без *_slopes) vs backup:", sigNoSlopes(after.model as Model) === sigNoSlopes(bm) ? "OK" : "РАСХОЖДЕНИЕ");
      const problems = roomLiningProblems(after.model as Model, probeRid);
      console.error(`комната после catch-восстановления: ${problems.length === 0 ? "пуста" : `живые записи остались (${problems.length})`}`);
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
