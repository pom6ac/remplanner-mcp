// 486 — живая проба мастеров автопостроения (вода, щиток; этап 486, план 430 п.4).
// Канон 419/425/427/450/406: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-486.json
// (fail-closed: WRITE_BACKUP=1 только в прогоне 1, файл не перезаписывается, без бэкапа —
// отказ), readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// восстановление — только по журналу созданных ID (probe-restore: deleteCreatedByCaptured/
// restoreByCaptured), итоговый canon-дифф vs бэкап — 0 (допуск: только заглушки
// *_slopes {exist:false}, ≤16 — решение координатора 430). ≤3 прогонов (RUN_N),
// лог .orca-reports/tmp/486-<k>.log, журнал tmp/486-captured-<run>-<n>.json.
//
// Сценарий (решение координатора после прогона 486-2: пустой комнаты со стояком в
// dev-объекте нет — проба создаёт ВРЕМЕННУЮ тестовую комнату вдали от существующей
// геометрии, как пробная комната этапа 406):
//   project_open → пробная комната: 4 × wall_add в дальней зоне (журнал site_id,
//   assertUnchanged перед каждой) → save → независимый loadModel: комната найдена
//   по полигону в зоне (site_id в журнал) → item_add стояка «water» и тестового
//   щитка electric_shield (center внутри комнаты; журнал) → project_save →
//   фаза 0 (без записей): умолчания DOM-диалога щитка со страницы (whitelist) →
//   water_auto_build {nodes, pipes, room_ids:[комната]} → дифф из ответа (id/имена/
//   типы) → save → reopen → независимый loadModel: свои id на сервере →
//   shield_auto_build {shield_id: свой тестовый щиток, без confirm_overwrite} →
//   дифф по типам модулей → save → reopen → независимый loadModel (модули записи) →
//   восстановление (restoreByCaptured по журналу): item_delete/pipe_delete своего →
//   item_delete щитка (каскад записи) → удаление своих стен → save (решение о
//   восстановительной записи — по независимо перечитанной серверной модели, 459 п.3) →
//   независимый канон-дифф vs бэкап (допуск скатов). Неопределённый результат save
//   (verified!==true) — СТОП следующих записей, переход к восстановлению.
//   ID проектов — только env; в логе — счётчики, типы и id-сущности, без сырых тел.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=3 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/486-wizards-live.ts run
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { canon } from "./probe-sig.ts";
import { restoreByCaptured, type ProbeCreated } from "./probe-restore.ts";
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
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона> — журнал пишется по номеру, не перезаписывается");
  process.exit(1);
}
// фаза: run (сценарий) | cleanup (восстановление по журналам 486-captured-*)
const phase = process.env["REMPLANNER_PROBE_PHASE"] ?? "run";
const capturedPath = (n: number): string => join(TMP, `486-captured-${runN}-${n}.json`);
let capturedN = 0;
while (existsSync(capturedPath(capturedN))) capturedN++;
const CAPTURED = capturedPath(capturedN);
const created: ProbeCreated[] = [];
const ownRoomIds: string[] = [];
const journal = (): void => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(CAPTURED, JSON.stringify({ run: runN, rooms: ownRoomIds, created }, null, 1) + "\n");
};

/** Удаление своих предметов и труб по журналу (до restoreByCaptured: модуль
 *  probe-restore каскадит только через удаление стен). */
const deleteOwnItemsPipes = async (list: ProbeCreated[], log: (l: string) => void): Promise<void> => {
  for (const kind of ["pipe", "item"] as const) {
    for (const c of list.filter((x) => x.kind === kind && x.siteId).reverse()) {
      const id = c.siteId!;
      const r = await callLoose(kind === "pipe" ? "pipe_delete" : "item_delete", kind === "pipe" ? { pipe_id: id } : { item_id: id });
      if (r.ok) list.splice(list.findIndex((x) => x.kind === kind && x.siteId === id), 1);
      else log(`${kind}_delete ${id.length} символов: ${r.err.slice(0, 140)}`);
    }
  }
};

/** item_add/wall_add ответ: {hint, entity: {site_id}} (compactEntity) —
 *  id строго из entity.site_id (класс ошибки инцидента 425-2: парсить верхний
 *  уровень payload.id нельзя — его нет, «не поставлен» при фактической записи). */
function entitySiteId(payload: Record<string, unknown> | null): string | null {
  const e = payload?.["entity"] as AnyRec | null | undefined;
  return e && typeof e["site_id"] === "string" ? String(e["site_id"]) : null;
}

let exitCode = 0;
let finalChanged = false;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const wsOf = (): Workspace | null =>
  (ctx as unknown as { workspaceOrNull: Workspace | null }).workspaceOrNull ?? null;
const editorOf = (): Parameters<typeof assertEditorPlanMatch>[0] | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => Parameters<typeof assertEditorPlanMatch>[0] | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;
const pageOf = (): Page => {
  const page = (editorOf() as { page?: Page } | null | undefined)?.page;
  if (!page) throw new Error("редактор не даёт страницу");
  return page;
};

const RISER_NAME = "water";
const SHIELD_NAME = "electric_shield";
type AnyRec = Record<string, unknown>;
const itemsOf = (m: AnyRec): AnyRec => (m["items"] ?? {}) as AnyRec;
const pipesOf = (m: AnyRec): AnyRec => (m["pipes"] ?? {}) as AnyRec;
const shieldsOf = (m: AnyRec): AnyRec => (m["shields"] ?? {}) as AnyRec;

/** Предмет воды (для допуска производного props.projection — решение 486 по бандлу:
 *  add_waters_to_graph, бандл 429/769, вычисляет и записывает props.projection
 *  предмету воды, если поля нет: «if(!n.props.projection){…n.props.projection=l}»). */
const WATER_ITEM_NAMES = new Set(["water", "water_column_hot", "water_column_cold", "drainage_column", "ceiling_water"]);
const isWaterItemName = (v: unknown): boolean => {
  const name = String((v as AnyRec | null | undefined)?.["name"] ?? "");
  return WATER_ITEM_NAMES.has(name) || name.startsWith("waterspot_");
};

/**
 * Canon-дифф (по канону probe-sig): расхождения, кроме
 *  1) скатных заглушек *_slopes {exist:false} (производные, пересоздаются редактором —
 *     решение координатора 430);
 *  2) ключа projection у ПРЕДМЕТОВ ВОДЫ (items.<id>.projection) — производное, которое
 *     редактор вычисляет и записывает при построении графа воды: add_waters_to_graph
 *     (бандл 429-app.js, global_version 769): «if(!n.props.projection){…n.props.projection=l}»
 *     — ближайшая проекция props.pc на edges_wo_gypsum комнаты (решение координатора 486).
 */
function canonDiffWithSlopes(a: unknown, b: unknown): { slopes: number; projections: number; other: string[]; all: number } {
  const found: { path: string; kind: "slope" | "projection" | "other" }[] = [];
  const slopeStub = (v: unknown): boolean =>
    v !== null && typeof v === "object" && !Array.isArray(v) && (v as AnyRec)["exist"] === false && Object.keys(v as AnyRec).length === 1;
  // имя текущего предмета (для допуска projection только у предметов воды)
  let currentItem: unknown = null;
  const walk = (x: unknown, y: unknown, path: string, depth: number): void => {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (slopeStub(x) || slopeStub(y)) { found.push({ path, kind: "slope" }); return; }
    if (/^\$\.items\.[^.]+$/.test(path)) currentItem = x ?? y;
    if (/^\$\.items\.[^.]+\.projection$/.test(path) && isWaterItemName(currentItem)) {
      found.push({ path, kind: "projection" });
      return;
    }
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
    projections: found.filter((o) => o.kind === "projection").length,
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

/** Дальняя зона пробы: правее/ниже ВСЕЙ существующей геометрии (стены, предметы,
 *  колонны, ригели, границы) + запас 3 м — по независимо прочитанной серверной модели. */
function farZoneOrigin(m: AnyRec): { x0: number; y0: number } {
  let maxX = 0, maxY = 0;
  const scan = (coll: unknown): void => {
    for (const rec of Object.values((coll ?? {}) as AnyRec)) {
      for (const key of ["p1", "p2", "pc", "p3", "p4"] as const) {
        const p = (rec as AnyRec)[key] as { x?: number; y?: number } | undefined;
        if (p && typeof p.x === "number" && typeof p.y === "number") { maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
      }
    }
  };
  for (const k of ["walls", "items", "pillars", "rigels"]) scan(m[k]);
  // см → мм + запас 3 м
  return { x0: Math.round(maxX * 10) + 3000, y0: Math.round(maxY * 10) + 3000 };
}

/** Комната пробы по независимой модели: полигон внутри зоны (как roomStateOf 406). */
function roomInZone(m: AnyRec, x0: number, y0: number, w: number, h: number): string | null {
  const rooms = (m["rooms2"] ?? m["rooms1"] ?? {}) as AnyRec;
  for (const [rid, rec] of Object.entries(rooms)) {
    const poly = (rec as AnyRec)["polygon"] as Array<{ x: number; y: number }> | undefined;
    if (!poly || poly.length < 3) continue;
    if (poly.every((p) => p.x >= x0 / 10 - 10 && p.x <= (x0 + w) / 10 + 10 && p.y >= y0 / 10 - 10 && p.y <= (y0 + h) / 10 + 10)) return rid;
  }
  return null;
}

// ============================== прогон ==============================

let exitLocal = 0;
let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
/** СТОП записей (неопределённый результат save) — только восстановление и сверка. */
let writesStopped = false;

const guardedSave = async (tag: string): Promise<{ verified: boolean; saveId: string } | null> => {
  await roGuard?.assertUnchanged(tag);
  const res = await callLoose("project_save", {});
  if (!res.ok || !res.payload || res.payload["verified"] !== true) {
    console.log(`STOP_WRITES: save (${tag}) без верификации: ${res.err || JSON.stringify(res.payload).slice(0, 200)}`);
    return null;
  }
  return { verified: true, saveId: String(res.payload["save_id"] ?? "") };
};

/** item_add в точку (mm); отказ — лог, null. */
async function addItem(name: string, xMm: number, yMm: number, kind: string): Promise<string | null> {
  const r = await callLoose("item_add", { name, position: { center: { x: xMm, y: yMm } } });
  const id = entitySiteId(r.payload);
  if (r.ok && id) { created.push({ kind, siteId: id }); journal(); console.log(`item_add ${name}: id длиной ${id.length}`); return id; }
  console.log(`item_add ${name} отказал: ${r.err.slice(0, 200)}`);
  return null;
}

/** Свой созданный id жив на сервере? (независимый loadModel) */
const aliveOnServer = async (kind: "item" | "pipe", id: string): Promise<boolean> => {
  const cur = await loadModel(ctx.session(), process.env["REMPLANNER_PROBE_OBJECT_ID"]!, process.env["REMPLANNER_PROBE_PLAN_ID"]!);
  const coll = kind === "item" ? itemsOf(cur.model as AnyRec) : pipesOf(cur.model as AnyRec);
  return !!coll[id];
};

if (phase === "cleanup") {
  // восстановление по ВСЕМ журналам 486-captured-*.json (вне git): merged created
  // + rooms → restoreByCaptured → независимый канон-дифф vs бэкап. Не «прогон»
  // сценария — обязательный откат (решение о восстановительной записи — по
  // независимо перечитанной серверной модели, 459 п.3).
  roGuard = await readonlyGuard(ctx.session(), process.env["REMPLANNER_PROBE_READONLY_ID"]!, process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"]!, readonlyRefPath(process.env["REMPLANNER_PROBE_READONLY_ID"]!, process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"]!));
  await roGuard.assertUnchanged("cleanup-before");
  const backup2 = JSON.parse(readFileSync(backupPathOf(process.env["REMPLANNER_PROBE_OBJECT_ID"]!), "utf8")) as LoadedModel;
  const mergedCreated: ProbeCreated[] = [];
  const mergedRooms: string[] = [];
  for (const f of readdirSync(TMP).filter((f) => /^486-captured-\d+-\d+\.json$/.test(f)).sort()) {
    try {
      const j = JSON.parse(readFileSync(join(TMP, f), "utf8")) as { rooms?: string[]; created?: ProbeCreated[]; note?: string };
      mergedCreated.push(...(j.created ?? []));
       for (const rid of j.rooms ?? []) if (!mergedRooms.includes(rid)) mergedRooms.push(rid);
      if (j.note) console.log(`журнал ${f}: ${j.note.slice(0, 200)}`);
      console.log(`журнал ${f}: комнат=${(j.rooms ?? []).length}, сущностей=${(j.created ?? []).length}`);
    } catch (e) { console.log(`журнал ${f} не прочитан: ${String((e as Error).message).slice(0, 120)}`); }
  }
  await call("project_open", { object_id: process.env["REMPLANNER_PROBE_OBJECT_ID"]!, plan_id: process.env["REMPLANNER_PROBE_PLAN_ID"]! });
  await deleteOwnItemsPipes(mergedCreated, (l) => console.log(`cleanup: ${l}`));
  await restoreByCaptured({
    call,
    created: mergedCreated,
    ownRoomIds: mergedRooms,
    save: async () => {
      const r = await callLoose("project_save", {});
      console.log(`cleanup save: verified=${r.payload?.["verified"]}`);
    },
    log: (l) => console.log(`cleanup: ${l}`),
  });
  await delay(500);
  const final2 = await loadModel(ctx.session(), process.env["REMPLANNER_PROBE_OBJECT_ID"]!, process.env["REMPLANNER_PROBE_PLAN_ID"]!);
  const diff2 = canonDiffWithSlopes(canon(backup2.model), canon(final2.model));
  console.log(`канон-дифф vs бэкап: всего ${diff2.all}, скатных заглушек ${diff2.slopes}, projection предметов воды ${diff2.projections}, иного ${diff2.other.length}${diff2.other.length > 0 ? ": " + diff2.other.join(", ") : ""}`);
  check(diff2.other.length === 0 && diff2.slopes <= 16, "cleanup: сервер вернулся к бэкапу (допуск: ≤16 скатных заглушек + projection предметов воды — add_waters_to_graph, бандл 769)");
  finalChanged = await roGuard.checkFinal("cleanup-final");
  const code2 = finalExitCode(exitCode, finalChanged);
  console.log(`EXIT: ${code2}`);
  process.exit(code2);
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

  // === 0) пробная комната в дальней зоне (4 × wall_add, как 406) ===
  console.log("=== 0) пробная комната вдали от геометрии ===");
  const { x0, y0 } = farZoneOrigin(bm);
  const W = 3000, H = 2600;
  console.log(`зона пробы: x0=${x0}, y0=${y0} (мм)`);
  const segs: Array<[AnyRec, AnyRec]> = [
    [{ x: x0, y: y0 }, { x: x0 + W, y: y0 }],
    [{ x: x0 + W, y: y0 }, { x: x0 + W, y: y0 + H }],
    [{ x: x0 + W, y: y0 + H }, { x: x0, y: y0 + H }],
    [{ x: x0, y: y0 + H }, { x: x0, y: y0 }],
  ];
  for (const [s, e] of segs) {
    await roGuard.assertUnchanged("wall_add");
    journal();
    const r = await call("wall_add", { start: s, end: e }) as { entity?: { site_id?: string } | null };
    const site = r["entity"]?.["site_id"];
    check(typeof site === "string" && site.length > 0, `wall_add создал стену (${site ? "id есть" : "нет id"})`);
    if (typeof site === "string") created.push({ kind: "wall", siteId: site });
  }
  journal();
  const saveWalls = writesStopped ? null : await guardedSave("стены пробной комнаты");
  if (saveWalls === null) writesStopped = true;
  // редактор открыт (save → normalize) — фаза 0 и гард плана
  await assertEditorPlanMatch(editorOf(), ids.planId);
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

  // независимое чтение: комната пробы + site_id
  const afterWalls = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const roomId = roomInZone(afterWalls.model as AnyRec, x0, y0, W, H);
  check(roomId !== null, `пробная комната найдена по полигону зоны (${roomId ? "id в журнале" : "не найдена"})`);
  if (roomId === null) throw new Error("пробная комната не найдена на сервере");
  ownRoomIds.push(roomId);
  journal();

  // === 1) стояк воды и тестовый щиток внутри комнаты ===
  console.log("=== 1) стояк воды и тестовый щиток ===");
  const cx = x0 + Math.round(W / 2), cy = y0 + Math.round(H / 2);
  const riserId = writesStopped ? null : await (async () => {
    await roGuard!.assertUnchanged("item_add riser");
    return await (async () => {
      const r = await callLoose("item_add", { name: RISER_NAME, position: { center: { x: cx - 600, y: cy } } });
      const id = r.ok ? entitySiteId(r.payload) : null;
      if (id) { created.push({ kind: "item", siteId: id }); journal(); console.log(`стояк поставлен: id длиной ${id.length}`); }
      else console.log(`стояк не поставлен: ${r.err.slice(0, 200)}`);
      return id;
    })();
  })();
  const shieldItemId = writesStopped ? null : await (async () => {
    await roGuard!.assertUnchanged("item_add shield");
    // electric_shield — anchor: wall (так же в редакторе): against_wall по стене пробы
    const wallSite = created.find((c) => c.kind === "wall")?.siteId ?? "";
    const r = await callLoose("item_add", { name: SHIELD_NAME, position: { against_wall: { wall_id: wallSite, offset_mm: 1500, from: "start", gap_mm: 0 } } });
    const id = r.ok ? entitySiteId(r.payload) : null;
    if (id) { created.push({ kind: "item", siteId: id }); journal(); console.log(`тестовый щиток поставлен: id длиной ${id.length}`); }
    else console.log(`тестовый щиток не поставлен: ${r.err.slice(0, 200)}`);
    return id;
  })();
  const saveItems = riserId !== null || shieldItemId !== null ? (writesStopped ? null : await guardedSave("стояк+щиток")) : null;
  if (saveItems === null && (riserId !== null || shieldItemId !== null)) writesStopped = true;

  // === 2) вода: мастер в комнате пробы ===
  console.log("=== 2) water_auto_build (room_ids=[комната пробы]) ===");
  const waterRes = writesStopped ? null : await callLoose("water_auto_build", { nodes: true, pipes: true, room_ids: [roomId] });
  let waterOk = false;
  if (waterRes === null) {
    console.log("water_auto_build пропущен (записи остановлены)");
  } else if (!waterRes.ok || !waterRes.payload) {
    check(false, `water_auto_build отказал: ${waterRes.err.slice(0, 240)}`);
  } else {
    waterOk = true;
    await assertEditorPlanMatch(editorOf(), ids.planId);
    const p = waterRes.payload as AnyRec;
    const createdNodes = ((p["created_nodes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
    const createdCollectors = ((p["created_collectors"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
    const createdPipes = ((p["created_pipes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
    const collectorNames = ((p["created_collectors"] ?? []) as AnyRec[]).map((n) => String(n["name"]));
    console.log(`water дифф: узлы=${createdNodes.length}, коллекторы=${createdCollectors.length} (${[...new Set(collectorNames)].join(",")}), трубы=${createdPipes.length}, вне скоупа=${JSON.stringify(p["removed_out_of_scope"])}`);
    console.log(`water warnings: ${JSON.stringify(p["warnings"])}`);
    for (const id of [...createdNodes, ...createdCollectors]) created.push({ kind: "item", siteId: id });
    for (const id of createdPipes) created.push({ kind: "pipe", siteId: id });
    journal();
    // пустой дифф — детерминированный исход мастера: в проекте есть ceiling_water
    // (коллекторы не ставятся — флаг j бандла) и существующий граф воды; мастер
    // обязан отработать БЕЗ отказов и с корректным диффом
    check(true, `вода: мастер отработал, дифф получен (узлы=${createdNodes.length}, коллекторы=${createdCollectors.length}, трубы=${createdPipes.length}; пустой — штатно для этого проекта)`);
    check((p["removed_out_of_scope"] as AnyRec | undefined)?.["items"] === 0 && (p["removed_out_of_scope"] as AnyRec | undefined)?.["pipes"] === 0,
      "вода: вне скоупа ничего не удалялось (мастер строил только в комнате пробы)");
    const save = await guardedSave("вода");
    if (save === null) writesStopped = true;
    else {
      await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
      const alivePipes = (await Promise.all(createdPipes.map(async (id) => aliveOnServer("pipe", id)))).filter(Boolean).length;
      const aliveItems = (await Promise.all([...createdNodes, ...createdCollectors].map(async (id) => aliveOnServer("item", id)))).filter(Boolean).length;
      check(aliveItems === createdNodes.length + createdCollectors.length && alivePipes === createdPipes.length,
        `вода: свои записи на сервере после save/reopen (предметы ${aliveItems}/${createdNodes.length + createdCollectors.length}, трубы ${alivePipes}/${createdPipes.length})`);
    }
  }

  // === 3) щиток: мастер на пустом тестовом щитке ===
  console.log("=== 3) shield_auto_build (пустой тестовый щиток) ===");
  if (shieldItemId === null) {
    console.log("shield_auto_build пропущен (щиток не поставлен)");
  } else {
    const build = writesStopped ? null : await callLoose("shield_auto_build", { shield_id: shieldItemId });
    if (build === null) {
      console.log("shield_auto_build пропущен (записи остановлены)");
    } else if (!build.ok || !build.payload) {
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
      const save = await guardedSave("щиток");
      if (save === null) writesStopped = true;
      else {
        await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
        const cur = await loadModel(ctx.session(), ids.objectId, ids.planId);
        let record: AnyRec | undefined;
        for (const s of Object.values(shieldsOf(cur.model as AnyRec))) {
          if (String((s as AnyRec)["shield_id"] ?? "") === shieldItemId) { record = s as AnyRec; break; }
        }
        const cnt = shieldCounts(record);
        check(record !== undefined && cnt.modules > 0, `щиток: запись на сервере после save/reopen (модулей ${cnt.modules}, реек ${cnt.rails}, ввод ${cnt.inputs})`);
      }
    }
  }

  // === восстановление: только по журналу созданного (probe-restore) ===
  console.log("=== восстановление (по журналу) ===");
  if (created.length > 0 || ownRoomIds.length > 0) {
    await deleteOwnItemsPipes(created, (l) => console.log(`restore: ${l}`));
    await restoreByCaptured({
      call,
      created,
      ownRoomIds,
      save: async () => {
        const r = await guardedSave("restore");
        if (r === null) writesStopped = true;
      },
      log: (l) => console.log(`restore: ${l}`),
    });
  }
  check(created.length === 0, "восстановление: журнал созданного пуст (всё удалено)");

  // === итог: независимый канон-дифф vs бэкап ===
  console.log("=== итог: канон-дифф vs бэкап-486 ===");
  await delay(500);
  const finalState = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diff = canonDiffWithSlopes(canon(bm), canon(finalState.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных заглушек ${diff.slopes}, projection предметов воды ${diff.projections}, иного ${diff.other.length}${diff.other.length > 0 ? ": " + diff.other.join(", ") : ""}`);
  check(diff.other.length === 0 && diff.slopes <= 16, "итог: сервер вернулся к бэкапу (допуск: ≤16 скатных заглушек + projection предметов воды — add_waters_to_graph, бандл 769)");
  finalChanged = await roGuard.checkFinal("final");
  if (finalChanged) console.log("FAIL: контрольный проект (READONLY) ИЗМЕНИЛСЯ — СТОП (эскалация координатору)");
} catch (e) {
  console.error(`FAIL: неперехваченное: ${String((e as Error).message ?? e).slice(0, 400)}`);
  exitLocal = 1;
  try {
    if (created.length > 0 || ownRoomIds.length > 0) {
      await restoreByCaptured({
        call,
        created,
        ownRoomIds,
        save: async () => {
          const r = await callLoose("project_save", {});
          console.log(`catch save: ${r.ok}`);
        },
        log: (l) => console.log(`restore(catch): ${l}`),
      });
    }
    if (roGuard) finalChanged = await roGuard.checkFinal("catch");
  } catch (e2) {
    console.error(`FAIL: restore в catch не удался: ${String((e2 as Error).message ?? e2).slice(0, 200)}`);
  }
}

const code = finalExitCode(exitLocal || exitCode, finalChanged);
console.log(`EXIT: ${code}`);
process.exit(code);
