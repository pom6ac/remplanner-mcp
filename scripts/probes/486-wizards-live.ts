// 486 — живая проба мастеров автопостроения (вода, щиток; этап 486, план 430 п.4).
// Канон 419/425/427/450: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-486.json
// (fail-closed: WRITE_BACKUP=1 только в прогоне 1, файл не перезаписывается, без бэкапа —
// отказ), readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// restore в finally (обратные операции: item_delete/pipe_delete СВОЕГО созданного),
// итоговый canon-дифф vs бэкап — 0 (допуск: только заглушки *_slopes {exist:false},
// ≤16 — решение координатора 430). ≤3 прогонов (RUN_N), лог .orca-reports/tmp/486-<k>.log.
//
// Сценарий:
//   project_open → фаза 0 (без записей): умолчания DOM-диалога щитка со страницы
//   (whitelist: voltage/socket/counter/phase/type_build/present) → фаза 1 ВОДА:
//   пустая комната со стояком (стояк есть, точек воды и труб в ней нет — иначе отказ
//   ДО записи) → item_add смесителя (in_room; не удался — лог с причиной, вода
//   продолжается трубами) → water_auto_build {nodes, pipes, room_ids:[комната]} →
//   дифф из ответа (только id/имена/типы) → project_save (guarded) → reopen →
//   независимый loadModel: свои id на сервере → восстановление: item_delete/pipe_delete
//   своего → save → фаза 2 ЩИТОК: свой ПУСТОЙ тестовый щиток (item_add electric_shield;
//   запись конструктора создаёт редактор при restore; существующие щитки НЕ трогаем —
//   деструктивный мастер и невозможность чистого отката) → shield_auto_build (без
//   confirm_overwrite) → дифф по типам модулей → save → reopen → независимый loadModel
//   (модули записи) → восстановление: item_delete своего щитка (каскад записи) → save →
//   независимый канон-дифф vs бэкап (допуск скатов). Неопределённый результат save
//   (verified!==true) — СТОП следующих записей, переход к восстановлению; решение о
//   восстановительной записи — по независимо перечитанной серверной модели (459 п.3).
//   ID проектов — только env; в логе — счётчики, типы и id-сущности, без сырых тел.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/486-wizards-live.ts run
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon } from "./probe-sig.ts";
import type { Workspace } from "../../src/workspace.ts";
import type { Page } from "playwright-core";
import { assertEditorPlanMatch, finalExitCode, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-486.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "486-wizards-live", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => c.text ?? "").join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) throw new Error(`${name}: ${text(res).slice(0, 600)}`);
  return JSON.parse(text(res)) as Record<string, unknown>;
};
const callLoose = async (name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; payload: Record<string, unknown> | null; err: string }> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const body = text(res);
  const isError = (res as { isError?: boolean }).isError === true;
  let payload: Record<string, unknown> | null = null;
  try { payload = JSON.parse(body) as Record<string, unknown>; } catch { payload = null; }
  return { ok: !isError, payload, err: isError ? body.slice(0, 240) : "" };
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона>");
  process.exit(1);
}

let exitCode = 0;
let finalChanged = false;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const pageOf = (): Page => {
  const editor = wsOf()?.editorOrNull() as { page?: Page } | null | undefined;
  const page = editor?.page;
  if (!page) throw new Error("редактор не даёт страницу");
  return page;
};

/** Рисеры воды (бандл 769: мастера строят от стояков water, water_column_hot/cold,
 *  drainage_column). */
const RISER_NAMES = new Set(["water", "water_column_hot", "water_column_cold", "drainage_column"]);
const SHIELD_ITEM_NAMES = new Set(["electric_shield", "electric_shield_internal", "electric_shield_old"]);
type AnyRec = Record<string, unknown>;
const itemsOf = (m: AnyRec): AnyRec => (m["items"] ?? {}) as AnyRec;
const pipesOf = (m: AnyRec): AnyRec => (m["pipes"] ?? {}) as AnyRec;
const shieldsOf = (m: AnyRec): AnyRec => (m["shields"] ?? {}) as AnyRec;

/** Canon-дифф (по канону probe-sig): расхождения, кроме скатных заглушек
 *  *_slopes {exist:false} (производные, пересоздаются редактором — решение 430). */
function canonDiffWithSlopes(a: unknown, b: unknown): { slopes: number; other: string[]; all: number } {
  const found: { path: string; kind: "slope" | "other" }[] = [];
  const slopeStub = (v: unknown): boolean =>
    v !== null && typeof v === "object" && !Array.isArray(v) && (v as AnyRec)["exist"] === false && Object.keys(v as AnyRec).length === 1;
  const walk = (x: unknown, y: unknown, path: string, depth: number): void => {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (slopeStub(x) || slopeStub(y)) { found.push({ path, kind: "slope" }); return; }
    if (depth >= 6 || Array.isArray(x) !== Array.isArray(y) || x === null || y === null || typeof x !== "object" || typeof y !== "object") {
      found.push({ path, kind: "other" });
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) { found.push({ path, kind: "other" }); return; }
      for (let i = 0; i < x.length; i++) walk(x[i], y[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const k of [...new Set([...Object.keys(x as AnyRec), ...Object.keys(y as AnyRec)])].sort())
      walk((x as AnyRec)[k], (y as AnyRec)[k], `${path}.${k}`, depth + 1);
  };
  walk(a, b, "$", 0);
  return {
    slopes: found.filter((o) => o.kind === "slope").length,
    other: found.filter((o) => o.kind === "other").map((o) => o.path).slice(0, 20),
    all: found.length,
  };
}

/** Содержимое записи щитка (whitelist-счётчики, как в src/wizards.ts). */
function shieldCounts(shield: AnyRec | undefined): { rails: number; modules: number; inputs: number; wires: number; buses: number; collectors: number } {
  const rails = ((shield?.["rails"] ?? {}) as AnyRec);
  let modules = 0;
  for (const r of Object.values(rails)) modules += Object.keys(((r as AnyRec)["modules"] ?? {}) as AnyRec).length;
  const n = (k: string): number => Object.keys(((shield?.[k] ?? {}) as AnyRec)).length;
  return { rails: Object.keys(rails).length, modules, inputs: n("inputs"), wires: n("wires"), buses: n("buses"), collectors: n("collectors") };
}

// ============================== прогон ==============================

let exitLocal = 0;
let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
/** СТОП записей (неопределённый результат save) — только восстановление и сверка. */
let writesStopped = false;
/** Созданное пробой (для восстановления в finally). */
const ours = {
  waterItems: [] as string[],
  waterPipes: [] as string[],
  mixerItem: null as string | null,
  shieldItem: null as string | null,
};

const guardedSave = async (tag: string): Promise<{ verified: boolean; saveId: string } | null> => {
  await roGuard?.assertUnchanged(tag);
  const res = await callLoose("project_save", {});
  if (!res.ok || !res.payload || res.payload["verified"] !== true) {
    console.log(`STOP_WRITES: save (${tag}) без верификации: ${res.err || JSON.stringify(res.payload).slice(0, 200)}`);
    return null;
  }
  return { verified: true, saveId: String(res.payload["save_id"] ?? "") };
};

/** Список id предметов комнаты (для контроля пустоты). */
function itemsInRoom(m: AnyRec, room: string): string[] {
  return Object.entries(itemsOf(m)).filter(([, it]) => (it as AnyRec)["id_room"] === room).map(([id]) => id);
}

try {
  const ids = probeWriteEnv();
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("before");

  // бэкап dev-объекта: fail-closed (прогон 1 — создать по явному флагу, дальше — читать)
  const backupPath = backupPathOf(ids.objectId);
  if (!existsSync(backupPath)) {
    if (process.env["REMPLANNER_PROBE_WRITE_BACKUP"] === "1") {
      const cur = await loadModel(ctx.session(), ids.objectId, ids.planId);
      writeFileSync(backupPath, JSON.stringify(cur, null, 1) + "\n", { mode: 0o600 });
      console.log(`backup written (${ids.objectId}, 486): ${backupPath}`);
    } else {
      console.error("нет бэкапа-486 — СТОП (первый прогон: REMPLANNER_PROBE_WRITE_BACKUP=1)");
      process.exit(1);
    }
  }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const bm = backup.model as AnyRec;

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });

  // === фаза 0: умолчания DOM-диалога щитка (без записей) ===
  console.log("=== фаза 0: умолчания DOM-диалога щитка (read-only) ===");
  try {
    const dialog = await pageOf().evaluate((): AnyRec => {
      const checked = (val: string): boolean | null => {
        const el = document.querySelector(`input[value="${val}"]`) as HTMLInputElement | null;
        return el ? el.checked : null;
      };
      const phaseEl = document.getElementById("electric_shield_phase") as HTMLSelectElement | null;
      const typeEl = document.getElementById("electric_shield_type_build") as HTMLSelectElement | null;
      return {
        voltage: checked("shield_module_voltage") === true,
        socket: checked("shield_module_socket") === true,
        counter: checked("shield_module_counter") === true,
        phase: phaseEl ? String(phaseEl.value) : null,
        type_build: typeEl ? String(typeEl.value) : null,
        present: phaseEl !== null || typeEl !== null || checked("shield_module_voltage") !== null,
      };
    });
    console.log(`диалог щитка на странице: ${JSON.stringify(dialog)}`);
    check(true, "умолчания диалога сняты (whitelist-поля)");
  } catch (e) {
    console.log(`диалог щитка недоступен (${String((e as Error).message).slice(0, 120)}) — используем встроенные умолчания MCP`);
  }

  // === фаза 1: вода — пустая комната со стояком ===
  console.log("=== фаза 1: вода — пустая комната со стояком ===");
  const serverBefore = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const beforeModel = serverBefore.model as AnyRec;
  let targetRoom: string | null = null;
  for (const [iid, it] of Object.entries(itemsOf(beforeModel))) {
    const name = String((it as AnyRec)["name"] ?? "");
    if (!RISER_NAMES.has(name)) continue;
    const room = (it as AnyRec)["id_room"] as string | null | undefined;
    if (!room) continue;
    // пустота: ни одной точки воды и ни одной трубы, чья вершина в этой комнате
    const hasSpots = Object.values(itemsOf(beforeModel)).some((x) => (x as AnyRec)["id_room"] === room && String((x as AnyRec)["name"] ?? "").startsWith("waterspot_"));
    if (hasSpots) continue;
    const hasPipes = Object.values(pipesOf(beforeModel)).some((p) => {
      const vx = (p as AnyRec)["items"] as AnyRec | undefined;
      return !!vx && Object.keys(vx).some((v) => (itemsOf(beforeModel)[v] as AnyRec | undefined)?.["id_room"] === room);
    });
    if (hasPipes) continue;
    targetRoom = room;
    console.log(`стояк-кандидат: id длиной ${iid.length}, комната: id длиной ${room.length}`);
    break;
  }
  // R-метка комнаты для item_add (model_get rooms[].site_id)
  let roomLabel: string | null = null;
  if (targetRoom !== null) {
    const roomsRes = await call("rooms_list", {}) as { rooms?: Array<{ id: string; site_id?: string }> };
    roomLabel = (roomsRes.rooms ?? []).find((r) => r.site_id === targetRoom)?.id ?? null;
    if (roomLabel === null) { targetRoom = null; }
  }
  if (targetRoom === null || roomLabel === null) {
    check(false, "вода: пустая комната со стояком не найдена — вода пропущена (записей нет)");
  } else {
    // смеситель — источник узла мастера (in_room corner nw; не удался — лог и трубы)
    const mixer = await callLoose("item_add", { name: "sink_mixer", position: { in_room: { room_id: roomLabel, corner: "nw" } } });
    if (mixer.ok && mixer.payload && typeof mixer.payload["id"] === "string") {
      ours.mixerItem = String(mixer.payload["id"]);
      console.log(`mixer поставлен: id длиной ${ours.mixerItem.length}`);
    } else {
      console.log(`mixer пропущен: ${mixer.err.slice(0, 160)}`);
    }
    const waterRes = await callLoose("water_auto_build", { nodes: true, pipes: true, room_ids: [targetRoom] });
    if (!waterRes.ok || !waterRes.payload) {
      check(false, `water_auto_build отказал: ${waterRes.err.slice(0, 240)}`);
    } else {
      // редактор открыт (prepareEditor у мастера) — гард «план в редакторе == серверу» (№6г 355)
      await assertEditorPlanMatch(wsOf()?.editorOrNull() as never, ids.planId);
      const p = waterRes.payload as AnyRec;
      const createdNodes = ((p["created_nodes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const createdCollectors = ((p["created_collectors"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const createdPipes = ((p["created_pipes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const nodeNames = ((p["created_nodes"] ?? []) as AnyRec[]).map((n) => String(n["name"]));
      console.log(`water дифф: узлы=${createdNodes.length} (${[...new Set(nodeNames)].join(",")}), коллекторы=${createdCollectors.length}, трубы=${createdPipes.length}, вне скоупа=${JSON.stringify(p["removed_out_of_scope"])}`);
      console.log(`water warnings: ${JSON.stringify(p["warnings"])}`);
      ours.waterItems = [...createdNodes, ...createdCollectors];
      ours.waterPipes = createdPipes;
      check(createdNodes.length + createdCollectors.length > 0 || createdPipes.length > 0, "вода: мастер что-то построил (узлы/коллекторы/трубы)");
      check((p["removed_out_of_scope"] as AnyRec | undefined)?.["items"] === 0, "вода: вне скоупа ничего не удалялось (мастер строил только в целевой комнате)");
      // узлы мастера привязаны к сантехнике (santeh_parent_id), если узлы созданы
      const nodeParents = ((p["created_nodes"] ?? []) as AnyRec[]).map((n) => String(n["santeh_parent_id"] ?? ""));
      check(createdNodes.length === 0 || nodeParents.every((x) => x !== "" && x !== "null" && x !== "undefined"), "вода: узлы привязаны к сантехнике (santeh_parent_id)");
      // save → reopen → независимое чтение
      const save = writesStopped ? null : await guardedSave("вода");
      if (save === null) { writesStopped = true; }
      else {
        await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
        const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
        const am = after.model as AnyRec;
        const itemsAlive = ours.waterItems.filter((id) => !!itemsOf(am)[id]).length;
        const pipesAlive = ours.waterPipes.filter((id) => !!pipesOf(am)[id]).length;
        check(itemsAlive === ours.waterItems.length && pipesAlive === ours.waterPipes.length,
          `вода: свои записи на сервере после save/reopen (предметы ${itemsAlive}/${ours.waterItems.length}, трубы ${pipesAlive}/${ours.waterPipes.length})`);
      }
      // восстановление воды: каскад item_delete (узел — вершина трубы), затем трубы
      await roGuard.assertUnchanged("restore-вода");
      let deletedItems = 0, deletedPipes = 0;
      if (ours.mixerItem !== null) {
        const r = await callLoose("item_delete", { item_id: ours.mixerItem });
        if (r.ok) { deletedItems++; ours.mixerItem = null; } else console.log(`restore: mixer не удалён: ${r.err.slice(0, 140)}`);
      }
      for (const id of ours.waterItems) {
        const r = await callLoose("item_delete", { item_id: id });
        if (r.ok) deletedItems++; else console.log(`restore: узел ${id.length} символов не удалён: ${r.err.slice(0, 140)}`);
      }
      for (const id of ours.waterPipes) {
        const r = await callLoose("pipe_delete", { pipe_id: id });
        if (r.ok) deletedPipes++; else console.log(`restore: труба ${id.length} символов не удалена: ${r.err.slice(0, 140)}`);
      }
      console.log(`restore воды: удалено предметов ${deletedItems}/${ours.waterItems.length + (ours.mixerItem !== null ? 0 : 1)}, труб ${deletedPipes}/${ours.waterPipes.length}`);
      ours.waterItems = []; ours.waterPipes = [];
      const saveRestore = await guardedSave("restore-вода");
      if (saveRestore === null) writesStopped = true;
    }
  }

  // === фаза 2: щиток — свой пустой тестовый щиток ===
  console.log("=== фаза 2: щиток — пустой тестовый щиток ===");
  const serverMid = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const midModel = serverMid.model as AnyRec;
  const preShieldItems = Object.entries(itemsOf(midModel)).filter(([, it]) => SHIELD_ITEM_NAMES.has(String((it as AnyRec)["name"] ?? "")));
  console.log(`щитки-предметы в проекте (не наши): ${preShieldItems.length} — НЕ трогаем (мастер деструктивен)`);
  let roomLabel2: string | null = null;
  if (targetRoom !== null) {
    const roomsRes = await call("rooms_list", {}) as { rooms?: Array<{ id: string; site_id?: string }> };
    roomLabel2 = (roomsRes.rooms ?? []).find((r) => r.site_id === targetRoom)?.id ?? null;
  }
  if (roomLabel2 === null) {
    const roomsRes = await call("rooms_list", {}) as { rooms?: Array<{ id: string; site_id?: string }> };
    roomLabel2 = (roomsRes.rooms ?? [])[0]?.id ?? null;
  }
  if (roomLabel2 === null) {
    check(false, "щиток: комнаты для постановки тестового щитка нет — фаза пропущена");
  } else {
    const add = await callLoose("item_add", { name: "electric_shield", position: { in_room: { room_id: roomLabel2, corner: "center" } } });
    if (!add.ok || !add.payload || typeof add.payload["id"] !== "string") {
      check(false, `щиток: тестовый щиток не поставлен — фаза пропущена: ${add.err.slice(0, 200)}`);
    } else {
      ours.shieldItem = String(add.payload["id"]);
      console.log(`тестовый щиток поставлен: id длиной ${ours.shieldItem.length}`);
      const build = await callLoose("shield_auto_build", { shield_id: ours.shieldItem });
      if (!build.ok || !build.payload) {
        check(false, `shield_auto_build отказал: ${build.err.slice(0, 240)}`);
      } else {
        const bp = build.payload as AnyRec;
        const byType = (bp["modules_by_type_after"] ?? {}) as AnyRec;
        const modulesTotal = Object.values(byType).reduce((n: number, v) => n + Number(v), 0);
        console.log(`shield дифф: erased=${bp["erased"] === null ? "null (был пуст)" : "непустой!"}, создано модулей=${bp["created_modules_total"]}, удалено=${bp["removed_modules_total"]}, типы=${JSON.stringify(byType)}`);
        console.log(`shield: ввод=${bp["inputs"]}, провода=${bp["wires"]}, шины=${bp["buses"]}, коллекторы=${bp["collectors"]}`);
        check(bp["erased"] === null, "щиток: тестовый щиток был пуст (erased=null, confirm_overwrite не требовался)");
        check(modulesTotal > 0 && Number(bp["created_modules_total"]) > 0, "щиток: мастер наполнил щиток модулями");
        check(String(bp["message"] ?? "").includes("ЧЕРНОВИК"), "щиток: в ответе граница ответственности (черновик, не проект)");
        const save = writesStopped ? null : await guardedSave("щиток");
        if (save === null) writesStopped = true;
        else {
          await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
          const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
          const am = after.model as AnyRec;
          let record: AnyRec | undefined;
          for (const s of Object.values(shieldsOf(am))) {
            if (String((s as AnyRec)["shield_id"] ?? "") === ours.shieldItem) { record = s as AnyRec; break; }
          }
          const cnt = shieldCounts(record);
          check(record !== undefined && cnt.modules > 0, `щиток: запись на сервере после save/reopen (модулей ${cnt.modules}, реек ${cnt.rails}, ввод ${cnt.inputs})`);
        }
        // восстановление: item_delete своего щитка — каскад записи (deleted_shields)
        await roGuard.assertUnchanged("restore-щиток");
        const del = await callLoose("item_delete", { item_id: ours.shieldItem });
        console.log(`restore щитка: item_delete ${del.ok ? "OK" : `не удался: ${del.err.slice(0, 140)}`}`);
        const del2 = del.ok ? null : await callLoose("shield_rail_delete", { item_id: ours.shieldItem, rail: 1 });
        if (del2 !== null) console.log(`restore щитка: shield_rail_delete ${del2.ok ? "OK" : del2.err.slice(0, 140)}`);
        ours.shieldItem = null;
        const saveRestore = await guardedSave("restore-щиток");
        if (saveRestore === null) writesStopped = true;
      }
    }
  }

  // === итог: независимый канон-дифф vs бэкап ===
  console.log("=== итог: канон-дифф vs бэкап-486 ===");
  await delay(500);
  const finalState = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diff = canonDiffWithSlopes(canon(bm), canon(finalState.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных заглушек ${diff.slopes}, иного ${diff.other.length}${diff.other.length > 0 ? ": " + diff.other.join(", ") : ""}`);
  check(diff.other.length === 0 && diff.slopes <= 16, "итог: сервер вернулся к бэкапу (допуск ≤16 скатных заглушек)");
  finalChanged = await roGuard.checkFinal("final");
  if (finalChanged) console.log("FAIL: контрольный проект (READONLY) ИЗМЕНИЛСЯ — СТОП (эскалация координатору)");
} catch (e) {
  console.error(`FAIL: неперехваченное: ${String((e as Error).message ?? e).slice(0, 400)}`);
  exitLocal = 1;
  try {
    if (roGuard) finalChanged = await roGuard.checkFinal("catch");
  } catch { /* гард уже отработал */ }
}

// восстановление при прерывании между фазами (best effort, по независимо
// перечитанной серверной модели — 459 п.3)
const cleanup = async (): Promise<void> => {
  const leftovers: string[] = [...ours.waterItems, ...ours.waterPipes];
  if (ours.mixerItem !== null) leftovers.push(ours.mixerItem);
  if (ours.shieldItem !== null) leftovers.push(ours.shieldItem);
  if (leftovers.length === 0) return;
  console.log(`cleanup: осталось своего на сервере/в модели: ${leftovers.length} — удаляю`);
  for (const id of leftovers) {
    if (ours.waterPipes.includes(id)) {
      const r = await callLoose("pipe_delete", { pipe_id: id }).catch(() => null);
      console.log(`cleanup pipe: ${r?.ok ?? false}`);
    } else {
      const r = await callLoose("item_delete", { item_id: id }).catch(() => null);
      console.log(`cleanup item: ${r?.ok ?? false}`);
    }
  }
  ours.waterItems = []; ours.waterPipes = []; ours.mixerItem = null; ours.shieldItem = null;
  const r = await callLoose("project_save", {}).catch(() => null);
  console.log(`cleanup save: ${r?.ok ?? false}`);
};
await cleanup().catch(() => {});

const code = finalExitCode(exitLocal || exitCode, finalChanged);
console.log(`EXIT: ${code}`);
process.exit(code);
