// 488 — живая проба ДВУХФАЗНЫХ мастеров автопостроения (вода, щиток; этап 488 —
// фикс ревью 487). Заменяет scripts/probes/486-wizards-live.ts (удалена: её
// находки 3/8/9/10 исправлены здесь).
// Канон 419/425/427/450/406: бэкап dev-объекта — КОРНЕВОЙ .orca-reports/backup-<dev>-488.json
// (fail-closed: WRITE_BACKUP=1 только в прогоне 1, файл не перезаписывается, без бэкапа —
// отказ), readonlyGuard/assertUnchanged READONLY перед каждой записью и в конце,
// восстановление — только по журналу созданных ID (probe-restore: deleteOwnItemsPipes/
// restoreByCaptured), итоговый canon-дифф vs бэкап — 0 (допуск: ≤16 заглушек *_slopes
// и появление projection у предметов воды — add_waters_to_graph бандла 769).
// ≤2 прогонов (RUN_N), лог .orca-reports/tmp/488-<k>.log, журнал tmp/488-captured-<run>-<n>.json.
//
// Фиксы ревью 487:
//   №3 — единственный путь записи: guardedSave с независимым чтением READONLY
//        непосредственно перед каждой записью; расхождение READONLY — терминальный
//        исход без каких-либо дальнейших записей (включая восстановительные);
//        catch чистит предметы/трубы по журналу; восстановительный save — тоже
//        через guardedSave;
//   №8 — успешная мутация без ожидаемого site_id останавливает ВСЕ записи этой
//        рабочей копии, сервер перечитывается для решения об откате; журнал
//        привязан к хешу пары (object_id, plan_id) — cleanup объединяет только
//        журналы той же пары;
//   №9 — на всех путях ошибок печатаются только фиксированные коды, статусы,
//        булевы признаки и счётчики (без тел ответа и текстов исключений);
//   №10 — допуск канон-диффа: только *_slopes-заглушки (путь + переход) и
//        появление projection у предметов воды (scripts/probes/probe-canon.ts).
//
// Сценарий (двухфазный протокол 488): project_open → пробная комната (4 × wall_add)
// → save → независимый loadModel: комната по полигону зоны → item_add стояка «water»
// и тестового щитка electric_shield (against_wall по стене пробы; id — только
// entity.site_id) → project_save → water_auto_build {nodes,pipes,room_ids:[комната]}
// (preview: модель не меняется) → water_auto_build {mode:"apply", preview_token} →
// save → reopen → независимый loadModel: свои id на сервере → shield_auto_build
// {shield_id: щиток} (preview: will_delete=null на пустом тестовом щитке) →
// mode:"apply" → save → reopen → независимый loadModel (модули записи) →
// восстановление по журналу (guardedSave) → независимый канон-дифф vs бэкап.
//   ID проектов — только env; в логе — счётчики, типы, коды и длины id, без сырых тел.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/488-wizards-live.ts run
import { createHash } from "node:crypto";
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
import { canonDiffStrict } from "./probe-canon.ts";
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
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-488.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 45 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "488-wizards-live", version: "0.0.0" });
const [ta, tb] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tb), client.connect(ta)]);
type TextContent = { content: { type: string; text?: string }[] };
const text = (r: unknown): string => ((r as TextContent).content ?? []).map((c) => c.text ?? "").join("");
const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  if ((res as { isError?: boolean }).isError) {
    // ревью 487 №9: наружу — только имя инструмента и код ошибки (без тела ответа)
    const code = errCode(text(res));
    throw new Error(`${name}: ${code}`);
  }
  return JSON.parse(text(res)) as Record<string, unknown>;
};
/** Код ошибки MCP из текста ответа (иначе — фиксированная метка, без тела). */
const errCode = (body: string): string => {
  try {
    const p = JSON.parse(body) as { code?: unknown; error?: { code?: unknown } };
    const c = (p["code"] ?? (p["error"] as { code?: unknown } | undefined)?.["code"]) ?? null;
    return typeof c === "string" && c !== "" ? c : "MCP_ERROR";
  } catch {
    return "MCP_ERROR";
  }
};
const callLoose = async (name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; payload: Record<string, unknown> | null; code: string }> => {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const body = text(res);
  const isError = (res as { isError?: boolean }).isError === true;
  let payload: Record<string, unknown> | null = null;
  try { payload = JSON.parse(body) as Record<string, unknown>; } catch { payload = null; }
  return { ok: !isError, payload, code: isError ? errCode(body) : "" };
};
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона> — журнал пишется по номеру, не перезаписывается");
  process.exit(1);
}
// фаза: run (сценарий) | cleanup (восстановление по журналам 488-captured-*)
const phase = process.env["REMPLANNER_PROBE_PHASE"] ?? "run";
const OBJECT_ID = process.env["REMPLANNER_PROBE_OBJECT_ID"] ?? "";
const PLAN_ID = process.env["REMPLANNER_PROBE_PLAN_ID"] ?? "";
/** Привязка журнала к паре (ревью 487 №8): хеш вместо самих id (id — только env). */
const idHash = createHash("sha256").update(`${OBJECT_ID}|${PLAN_ID}`).digest("hex").slice(0, 12);
const capturedPath = (n: number): string => join(TMP, `488-captured-${runN}-${n}.json`);
let capturedN = 0;
while (existsSync(capturedPath(capturedN))) capturedN++;
const CAPTURED = capturedPath(capturedN);
const created: ProbeCreated[] = [];
const ownRoomIds: string[] = [];
const journal = (): void => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(CAPTURED, JSON.stringify({ idHash: idHash, run: runN, rooms: ownRoomIds, created }, null, 1) + "\n");
};

/** Удаление своих предметов и труб по журналу (до restoreByCaptured: модуль
 *  probe-restore каскадит только через удаление стен). */
const deleteOwnItemsPipes = async (list: ProbeCreated[], log: (l: string) => void): Promise<void> => {
  for (const kind of ["pipe", "item"] as const) {
    for (const c of list.filter((x) => x.kind === kind && x.siteId).reverse()) {
      const id = c.siteId!;
      const r = await callLoose(kind === "pipe" ? "pipe_delete" : "item_delete", kind === "pipe" ? { pipe_id: id } : { item_id: id });
      if (r.ok) list.splice(list.findIndex((x) => x.kind === kind && x.siteId === id), 1);
      else log(`${kind}_delete отказ (${id.length} симв): ${r.code}`);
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
/** СТОП записей (неопределённый результат save, отсутствие site_id). */
let writesStopped = false;
const log = (l: string): void => console.log(l);

/**
 * ЕДИНСТВЕННЫЙ путь записи (ревью 487 №3): независимое чтение READONLY
 * непосредственно перед каждой записью (assertUnchanged — при расхождении
 * process.exit(1), терминальный исход — никаких дальнейших записей, включая
 * восстановительные). roGuard обязан существовать — null не пропускается.
 */
const guardedSave = async (tag: string): Promise<{ verified: boolean; saveId: string } | null> => {
  if (!roGuard) throw new Error("гард READONLY не создан — записей быть не должно");
  await roGuard.assertUnchanged(tag);
  const res = await callLoose("project_save", {});
  if (!res.ok || !res.payload || res.payload["verified"] !== true) {
    // ревью 487 №9: наружу — только код и СЧЁТЧИКИ расхождений (без тел и текстов)
    const details = res.payload?.["details"] as AnyRec | undefined;
    const counts: Record<string, number> = {};
    if (details && typeof details === "object") {
      for (const [k, v] of Object.entries(details)) {
        if (Array.isArray(v)) counts[k] = v.length;
      }
    }
    console.log(`STOP_WRITES: save (${tag}) без верификации: код=${res.code || "unknown"} verified=false расхождения=${JSON.stringify(counts)}`);
    writesStopped = true;
    return null;
  }
  return { verified: true, saveId: String(res.payload["save_id"] ?? "") };
};

/** Ревью 487 №8: успешная мутация без ожидаемого site_id — стоп ВСЕХ записей
 *  этой рабочей копии + независимое перечитывание сервера для решения об откате. */
const stopWritesNoId = async (what: string): Promise<void> => {
  writesStopped = true;
  console.log(`STOP_WRITES: ${what} прошёл без entity.site_id — записи остановлены, сервер перечитывается`);
  try {
    const cur = await loadModel(ctx.session(), OBJECT_ID, PLAN_ID);
    const alive = created.filter((c) => c.siteId).filter((c) => {
      const coll = c.kind === "item" ? itemsOf(cur.model as AnyRec) : c.kind === "pipe" ? pipesOf(cur.model as AnyRec) : (cur.model as AnyRec)["walls"];
      return coll && Boolean((coll as AnyRec)[c.siteId!]);
    }).length;
    console.log(`сервер перечитан: своих сущностей с известными id на сервере ${alive}/${created.filter((c) => c.siteId).length} — откат по журналу в cleanup`);
  } catch {
    console.log("сервер перечитать не удалось — откат по журналу в cleanup");
  }
};

/** item_add в точку (mm); отказ или отсутствие site_id — лог, null. */
async function addItem(name: string, xMm: number, yMm: number, kind: string): Promise<string | null> {
  if (writesStopped) return null;
  await roGuard!.assertUnchanged("item_add");
  const r = await callLoose("item_add", { name, position: { center: { x: xMm, y: yMm } } });
  const id = r.ok ? entitySiteId(r.payload) : null;
  if (r.ok && id) { created.push({ kind, siteId: id }); journal(); console.log(`item_add ${name}: id длиной ${id.length}`); return id; }
  if (r.ok && !id) { await stopWritesNoId(`item_add ${name}`); return null; }
  console.log(`item_add ${name} отказал: код=${r.code}`);
  return null;
}

/** Свой созданный id жив на сервере? (независимый loadModel) */
const aliveOnServer = async (kind: "item" | "pipe", id: string): Promise<boolean> => {
  const cur = await loadModel(ctx.session(), OBJECT_ID, PLAN_ID);
  const coll = kind === "item" ? itemsOf(cur.model as AnyRec) : pipesOf(cur.model as AnyRec);
  return Boolean(coll[id]);
};

if (phase === "cleanup") {
  // восстановление по журналам 488-captured-*.json ТОЙ ЖЕ пары (idHash, ревью 487 №8)
  // вне git: merged created + rooms → restoreByCaptured → независимый канон-дифф vs бэкап
  if (!OBJECT_ID || !PLAN_ID) {
    console.error("нужны REMPLANNER_PROBE_OBJECT_ID и REMPLANNER_PROBE_PLAN_ID (привязка журналов по idHash)");
    process.exit(1);
  }
  roGuard = await readonlyGuard(ctx.session(), process.env["REMPLANNER_PROBE_READONLY_ID"]!, process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"]!, readonlyRefPath(process.env["REMPLANNER_PROBE_READONLY_ID"]!, process.env["REMPLANNER_PROBE_READONLY_PLAN_ID"]!));
  await roGuard.assertUnchanged("cleanup-before");
  const backup2 = JSON.parse(readFileSync(backupPathOf(OBJECT_ID), "utf8")) as LoadedModel;
  const mergedCreated: ProbeCreated[] = [];
  const mergedRooms: string[] = [];
  for (const f of readdirSync(TMP).filter((f) => /^488-captured-\d+-\d+\.json$/.test(f)).sort()) {
    try {
      const j = JSON.parse(readFileSync(join(TMP, f), "utf8")) as { idHash?: string; rooms?: string[]; created?: ProbeCreated[] };
      if (j.idHash !== idHash) { console.log(`журнал ${f}: другая пара (idHash не совпал) — пропущен`); continue; }
      mergedCreated.push(...(j.created ?? []));
      for (const rid of j.rooms ?? []) if (!mergedRooms.includes(rid)) mergedRooms.push(rid);
      console.log(`журнал ${f}: комнат=${(j.rooms ?? []).length}, сущностей=${(j.created ?? []).length}`);
    } catch {
      console.log(`журнал ${f} не прочитан (формат журнала)`);
    }
  }
  await call("project_open", { object_id: OBJECT_ID, plan_id: PLAN_ID });
  await deleteOwnItemsPipes(mergedCreated, log);
  await restoreByCaptured({
    call,
    created: mergedCreated,
    ownRoomIds: mergedRooms,
    save: async () => {
      // восстановительная запись — тоже через гард (ревью 487 №3)
      const r = await guardedSave("cleanup-restore");
      console.log(`cleanup save: verified=${String(r?.verified ?? false)}`);
    },
    log: (l) => console.log(`cleanup: ${l}`),
  });
  await delay(500);
  const final2 = await loadModel(ctx.session(), OBJECT_ID, PLAN_ID);
  const diff2 = canonDiffStrict(canon(backup2.model), canon(final2.model));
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
      console.log(`backup written (${ids.objectId}, 488): ${backupPath}`);
    } else {
      console.error("нет бэкапа-488 — СТОП (первый прогон: REMPLANNER_PROBE_WRITE_BACKUP=1)");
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
    if (writesStopped) break;
    await roGuard!.assertUnchanged("wall_add");
    journal();
    const r = await callLoose("wall_add", { start: s, end: e });
    const site = r.ok ? entitySiteId(r.payload) : null;
    if (r.ok && site) {
      check(true, `wall_add создал стену (id есть)`);
      created.push({ kind: "wall", siteId: site });
    } else if (r.ok && !site) {
      check(false, "wall_add прошёл без entity.site_id — записи остановлены");
      await stopWritesNoId("wall_add");
    } else {
      check(false, `wall_add отказал: код=${r.code}`);
    }
  }
  journal();
  if (!writesStopped && created.length > 0) {
    const saveWalls = await guardedSave("стены пробной комнаты");
    if (saveWalls === null) writesStopped = true;
  }
  // редактор открыт (save → normalize) — гард плана
  if (!writesStopped) await assertEditorPlanMatch(editorOf(), ids.planId);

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
  const riserId = writesStopped ? null : await addItem(RISER_NAME, cx - 600, cy, "item");
  // electric_shield — anchor: wall (так же в редакторе): against_wall по стене пробы;
  // запись конструктора создаётся существующим shield-инструментом (486 spec):
  // без неё редактор при restore создаёт запись по умолчанию, которой нет в
  // рабочей копии — верификация save не сойдётся (причина СТОП прогона 488-1)
  let shieldItemId: string | null = null;
  if (!writesStopped) {
    await roGuard!.assertUnchanged("item_add shield");
    const wallSite = created.find((c) => c.kind === "wall")?.siteId ?? "";
    const r = await callLoose("item_add", { name: SHIELD_NAME, position: { against_wall: { wall_id: wallSite, offset_mm: 1500, from: "start", gap_mm: 0 } } });
    const id = r.ok ? entitySiteId(r.payload) : null;
    if (r.ok && id) { created.push({ kind: "item", siteId: id }); journal(); console.log(`тестовый щиток поставлен: id длиной ${id.length}`); shieldItemId = id; }
    else if (r.ok && !id) await stopWritesNoId("item_add electric_shield");
    else console.log(`тестовый щиток не поставлен: код=${r.code}`);
  }
  if (!writesStopped && shieldItemId !== null) {
    await roGuard!.assertUnchanged("shield_rail_add");
    const rr = await callLoose("shield_rail_add", { item_id: shieldItemId });
    if (rr.ok) {
      journal();
      console.log("щиток: запись конструктора создана (shield_rail_add, 1 пустая рейка — доказанно пустой щиток)");
    } else {
      console.log(`STOP_WRITES: shield_rail_add отказал: код=${rr.code} — записи остановлены`);
      writesStopped = true;
    }
  }
  if (!writesStopped && (riserId !== null || shieldItemId !== null)) {
    const saveItems = await guardedSave("стояк+щиток");
    if (saveItems === null) writesStopped = true;
  }

  // === 2) вода: preview → apply (двухфазный протокол, решение 488 п.1/п.2) ===
  console.log("=== 2) water_auto_build: preview → apply (room_ids=[комната пробы]) ===");
  let waterToken: string | null = null;
  if (writesStopped) {
    console.log("water_auto_build пропущен (записи остановлены)");
  } else {
    const preview = await callLoose("water_auto_build", { nodes: true, pipes: true, room_ids: [roomId] });
    if (!preview.ok || !preview.payload) {
      check(false, `water preview отказал: код=${preview.code}`);
    } else {
      await assertEditorPlanMatch(editorOf(), ids.planId);
      const p = preview.payload as AnyRec;
      const addedNodes = ((p["added_nodes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const addedCollectors = ((p["added_collectors"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const addedPipes = ((p["added_pipes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
      const removedItems = ((p["removed_items"] ?? []) as AnyRec[]).length;
      const removedPipes = ((p["removed_pipes"] ?? []) as AnyRec[]).length;
      const moved = ((p["moved_nodes"] ?? []) as AnyRec[]).length;
      const merged = ((p["merged_nodes"] ?? []) as AnyRec[]).length;
      const oos = (p["out_of_scope"] ?? null) as AnyRec | null;
      waterToken = typeof p["preview_token"] === "string" ? p["preview_token"] : null;
      console.log(`water preview: добавлено узлы=${addedNodes.length}, коллекторы=${addedCollectors.length}, трубы=${addedPipes.length}; удалено items=${removedItems}, pipes=${removedPipes}; перенесено=${moved}, объединено=${merged}; вне скоупа=${oos ? `items=${(oos["item_ids"] as AnyRec[]).length},pipes=${(oos["pipe_ids"] as AnyRec[]).length}` : "null"}`);
      console.log(`water warnings: ${JSON.stringify(p["warnings"] ?? [])}`);
      check(waterToken !== null, "вода: preview вернул preview_token");
      // модель НЕ изменена: apply обязателен (двухфазный протокол)
      const beforeApply = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const oosAfterPreview = addedNodes.filter((id) => (itemsOf(beforeApply.model as AnyRec))[id]).length;
      check(oosAfterPreview === 0, "вода: preview не менял сервер (своих id на сервере нет)");
      if (oos && ((oos["item_ids"] as AnyRec[]).length > 0 || (oos["pipe_ids"] as AnyRec[]).length > 0)) {
        check(false, "вода: мастер затронул сущности вне комнаты пробы — apply ожидаемо откажет");
      }
      const apply = await callLoose("water_auto_build", { mode: "apply", preview_token: waterToken ?? "" });
      if (!apply.ok || !apply.payload) {
        check(false, `water apply отказал: код=${apply.code}`);
      } else {
        const ap = apply.payload as AnyRec;
        const appliedNodes = ((ap["added_nodes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
        const appliedPipes = ((ap["added_pipes"] ?? []) as AnyRec[]).map((n) => String(n["id"]));
        console.log(`water apply: узлы=${appliedNodes.length}, коллекторы=${((ap["added_collectors"] ?? []) as AnyRec[]).length}, трубы=${appliedPipes.length}`);
        check(true, "вода: apply применён");
        for (const id of [...addedNodes, ...addedCollectors]) created.push({ kind: "item", siteId: id });
        for (const id of addedPipes) created.push({ kind: "pipe", siteId: id });
        journal();
        // каждый возвращённый id существует в итоговой модели (ревью 487 №7)
        const modelNow = await loadModel(ctx.session(), ids.objectId, ids.planId);
        const allIds = [...appliedNodes, ...appliedPipes];
        const missing = allIds.filter((id) => !(itemsOf(modelNow.model as AnyRec))[id] && !(pipesOf(modelNow.model as AnyRec))[id]).length;
        check(missing === 0, `вода: все возвращённые apply id существуют в модели (${allIds.length - missing}/${allIds.length})`);
        const save = await guardedSave("вода");
        if (save === null) writesStopped = true;
        else {
          await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
          const alivePipes = (await Promise.all(addedPipes.map(async (id) => aliveOnServer("pipe", id)))).filter(Boolean).length;
          const aliveItems = (await Promise.all([...addedNodes, ...addedCollectors].map(async (id) => aliveOnServer("item", id)))).filter(Boolean).length;
          check(aliveItems === addedNodes.length + addedCollectors.length && alivePipes === addedPipes.length,
            `вода: свои записи на сервере после save/reopen (предметы ${aliveItems}/${addedNodes.length + addedCollectors.length}, трубы ${alivePipes}/${addedPipes.length})`);
        }
      }
    }
  }

  // === 3) щиток: preview → apply на ПУСТОМ тестовом щитке ===
  console.log("=== 3) shield_auto_build: preview → apply (пустой тестовый щиток) ===");
  if (shieldItemId === null) {
    console.log("shield_auto_build пропущен (щиток не поставлен)");
  } else if (writesStopped) {
    console.log("shield_auto_build пропущен (записи остановлены)");
  } else {
    const beforePreview = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const preview = await callLoose("shield_auto_build", { shield_id: shieldItemId });
    if (!preview.ok || !preview.payload) {
      check(false, `shield preview отказал: код=${preview.code}`);
    } else {
      const pp = preview.payload as AnyRec;
      const token = typeof pp["preview_token"] === "string" ? pp["preview_token"] : null;
      const byType = (pp["modules_by_type_after"] ?? {}) as AnyRec;
      const modulesTotal = Object.values(byType).reduce((n: number, v) => n + Number(v), 0);
      console.log(`shield preview: will_delete=${pp["will_delete"] === null ? "null (пуст)" : "непустой!"}, destructive=${String(pp["destructive"])}, создано модулей=${String(pp["created_modules_total"])}, удалено=${String(pp["removed_modules_total"])}, типы=${JSON.stringify(byType)}`);
      check(token !== null, "щиток: preview вернул preview_token");
      check(pp["will_delete"] === null, "щиток: тестовый щиток был пуст (will_delete=null)");
      check(modulesTotal > 0 && Number(pp["created_modules_total"]) > 0, "щиток: мастер наполнил щиток модулями (preview)");
      check(String(pp["message"] ?? "").includes("ЧЕРНОВИК"), "щиток: в ответе граница ответственности (черновик, не проект)");
      // решение координатора 488-3: preview ничего не меняет — независимая сверка
      // модели сервера до/после preview
      const afterPreview = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const shieldsBeforePv = shieldsOf(beforePreview.model as AnyRec);
      const shieldsAfterPv = shieldsOf(afterPreview.model as AnyRec);
      const recordsChanged = Object.keys(shieldsAfterPv).filter((k) => JSON.stringify(shieldsAfterPv[k]) !== JSON.stringify((shieldsBeforePv as AnyRec)[k] ?? null)).length;
      const modulesOnServer = Object.values(shieldsAfterPv).reduce((n: number, s) => {
        const rails = ((s as AnyRec)["rails"] ?? {}) as AnyRec;
        for (const rr of Object.values(rails)) n += Object.keys(((rr as AnyRec)["modules"] ?? {}) as AnyRec).length;
        return n;
      }, 0);
      check(recordsChanged === 0 && modulesOnServer === 0, `щиток: preview не менял сервер (записей изменилось ${recordsChanged}, модулей на сервере ${modulesOnServer})`);
      const apply = await callLoose("shield_auto_build", { shield_id: shieldItemId, mode: "apply", preview_token: token ?? "" });
      if (!apply.ok || !apply.payload) {
        check(false, `shield apply отказал: код=${apply.code}`);
      } else {
        check(true, "щиток: apply применён");
        const save = await guardedSave("щиток");
        if (save === null) writesStopped = true;
        else {
          await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
          const cur = await loadModel(ctx.session(), ids.objectId, ids.planId);
          // решение координатора 488-3: изменилась ТОЛЬКО целевая запись SHIELDS
          const shieldsNow = shieldsOf(cur.model as AnyRec);
          const shieldsBackup = shieldsOf(bm);
          let foreignChanged = 0;
          for (const [k, rec] of Object.entries(shieldsNow)) {
            if (String((rec as AnyRec)["shield_id"] ?? "") === shieldItemId) continue;
            if (JSON.stringify(rec) !== JSON.stringify((shieldsBackup as AnyRec)[k] ?? null)) foreignChanged++;
          }
          let record: AnyRec | undefined;
          for (const s of Object.values(shieldsNow)) {
            if (String((s as AnyRec)["shield_id"] ?? "") === shieldItemId) { record = s as AnyRec; break; }
          }
          const rails = ((record?.["rails"] ?? {}) as AnyRec);
          let modules = 0;
          for (const rr of Object.values(rails)) modules += Object.keys(((rr as AnyRec)["modules"] ?? {}) as AnyRec).length;
          check(foreignChanged === 0, `щиток: чужие записи SHIELDS не изменены (${foreignChanged})`);
          check(record !== undefined && modules > 0, `щиток: запись на сервере после save/reopen (модулей ${modules}, реек ${Object.keys(rails).length})`);
        }
      }
    }
  }

  // === восстановление: только по журналу созданного (probe-restore), save через гард ===
  console.log("=== восстановление (по журналу) ===");
  if (created.length > 0 || ownRoomIds.length > 0) {
    await deleteOwnItemsPipes(created, log);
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
  console.log("=== итог: канон-дифф vs бэкап-488 ===");
  await delay(500);
  const finalState = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const diff = canonDiffStrict(canon(bm), canon(finalState.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных заглушек ${diff.slopes}, projection предметов воды ${diff.projections}, иного ${diff.other.length}${diff.other.length > 0 ? ": " + diff.other.join(", ") : ""}`);
  check(diff.other.length === 0 && diff.slopes <= 16, "итог: сервер вернулся к бэкапу (допуск: ≤16 скатных заглушек + projection предметов воды — add_waters_to_graph, бандл 769)");
  finalChanged = await roGuard.checkFinal("final");
  if (finalChanged) console.log("FAIL: контрольный проект (READONLY) ИЗМЕНИЛСЯ — СТОП (эскалация координатору)");
} catch (e) {
  // ревью 487 №9: только фиксированный признак сбоя (без текста исключения);
  // ревью 487 №3: catch чистит предметы/трубы по журналу, восстановительный save
  // — через guardedSave (независимое чтение READONLY перед записью)
  console.error("FAIL: неперехваченное (детали в отчёте пробы, текст исключения наружу не идёт)");
  exitLocal = 1;
  try {
    if (roGuard) await roGuard.assertUnchanged("catch-before-restore");
    if (created.length > 0 || ownRoomIds.length > 0) {
      await deleteOwnItemsPipes(created, (l) => console.log(`restore(catch): ${l}`));
      await restoreByCaptured({
        call,
        created,
        ownRoomIds,
        save: async () => {
          const r = await guardedSave("restore-catch");
          console.log(`restore(catch) save: verified=${String(r?.verified ?? false)}`);
        },
        log: (l) => console.log(`restore(catch): ${l}`),
      });
    }
    if (roGuard) finalChanged = await roGuard.checkFinal("catch");
  } catch {
    console.error("FAIL: restore в catch не удался");
  }
}

await closeBrowser().catch(() => {});
const code = finalExitCode(exitLocal || exitCode, finalChanged);
console.log(`EXIT: ${code}`);
process.exit(code);
