// 495 — съём эталона записи стяжки кликом UI (лист «Стяжка», этап 495, шаг 1).
// Формат записи rooms2[].caps снимается кликом apply-инструмента на ВРЕМЕННОЙ
// комнате dev-объекта (создана пробой room_add_rect, журнал ID — до записи):
//   project_open → room_add_rect (дальняя зона, вне геометрии) → save → reopen →
//   для каждого ключа cap_wet/cap_halfwet/cap_dry/cap_finish: reload страницы →
//   лист styazhka → выбор инструмента → клик в центр временной комнаты →
//   чтение caps комнаты страницы → черновик эталона tmp/495-etalon-<kind>.json
//   (сырые записи — ВНЕ git, как 430d-working); клики на сервер НЕ сохраняются
//   никогда. Дополнительно (кап_*) толщина через контекстное меню
//   #cm-floor-cap--height (значение в см интерфейса) — подтверждение единиц
//   height (см модели). Откат: удаление своих стен по журналу (probe-restore) →
//   save → канон-дифф vs бэкап (probe-canon: *_slopes и projection предметов
//   воды — допуск). КОНТРОЛЬ: сервер до отката == бэкапу (клики не сохранялись).
// Г арды: probe-guard (READONLY перед каждой записью, эталон фиксированный),
// backup fail-closed КОРНЕВОЙ .orca-reports/backup-<dev>-495.json
// (WRITE_BACKUP=1 только прогон 1). Вывод — белый список (счётчики/типы/статусы);
// сырые записи стяжки — только в файлы tmp вне git. Без /dev/null, rm по
// .orca-reports запрещён.
//   REMPLANNER_PROBE_OBJECT_ID=… REMPLANNER_PROBE_PLAN_ID=… \
//   REMPLANNER_PROBE_READONLY_ID=… REMPLANNER_PROBE_READONLY_PLAN_ID=… \
//   REMPLANNER_PROBE_RUN_N=1 [REMPLANNER_PROBE_WRITE_BACKUP=1] \
//   node scripts/probes/495-cap-etalon.ts run
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, type LoadedModel } from "../../src/api.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import type { Model } from "../../src/model/types.ts";
import type { EditorHandle } from "../../src/editor/adapter.ts";
import { canon, sig } from "./probe-sig.ts";
import { canonDiffStrict } from "./probe-canon.ts";
import { assertEditorPlanMatch, assertTargetPair, finalExitCode, guardedSave, probeWriteEnv, readonlyGuard, readonlyRefPath } from "./probe-guard.ts";
import { deleteWallsBySiteIds, type ProbeCreated } from "./probe-restore.ts";
import { clearFog, clickAt, escape, pickTool, setMenuField, switchSheet, type P } from "./phase2-lib.ts";

const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
const TMP = join(ROOT_DIR(), ".orca-reports", "tmp");
mkdirSync(TMP, { recursive: true });
const backupPathOf = (objectId: string): string => join(ROOT_DIR(), ".orca-reports", `backup-${objectId}-495.json`);
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 50 * 60_000).unref();

const ctx = new ServerContext();
const server = buildServer(ctx);
const client = new Client({ name: "495-cap-etalon", version: "0.0.0" });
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
if (process.argv[2] !== "check" && process.argv[2] !== "cleanup-walls" && !/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона>");
  process.exit(1);
}
// журнал ID (до записи): временная комната и её стены — только там
const journalPath = (n: number): string => join(TMP, `495-captured-etalon-${runN || "x"}-${n}.json`);
let journalN = 0;
while (existsSync(journalPath(journalN))) journalN++;
const JOURNAL = journalPath(journalN);
type Journal = { room_id?: string; wall_site_ids: string[] };
let journal: Journal = { wall_site_ids: [] };
const journalWrite = (): void => writeFileSync(JOURNAL, JSON.stringify(journal, null, 1) + "\n");

// ключи листа «Стяжка» (бандл 429: "floor_cap"===e → t=[cap_dry, cap_finish, cap_halfwet, cap_wet])
const CAP_KEYS = ["cap_wet", "cap_halfwet", "cap_dry", "cap_finish"] as const;
const SHEET = "styazhka"; // старое имя листа floor_cap (навигация data-plan)
// временная комната: дальняя зона вне существующей геометрии (как 486), 3000×2500 мм
const ROOM_ORIGIN = { x: 14_000, y: 12_000 };
const ROOM_W = 3_000, ROOM_D = 2_500;

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { console.log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };
const editorOf = (): EditorHandle | null =>
  (ctx as unknown as { workspaceOrNull: { editorOrNull: () => EditorHandle | null } | null }).workspaceOrNull?.editorOrNull?.() ?? null;

/** caps временной комнаты со страницы (рабочая модель страницы после кликов). */
const pageCaps = (page: import("playwright-core").Page, rid: string): Promise<Array<Record<string, unknown>>> =>
  page.evaluate((roomId) => {
    const m: any = (window as any).project.copy("server");
    const r = (m.rooms2 ?? {})[roomId] ?? {};
    return JSON.parse(JSON.stringify(Array.isArray(r.caps) ? r.caps : []));
  }, rid);

/** центр временной комнаты в координатах модели (см); origin — внутренний левый
 *  верхний угол, Y вниз (room_add_rect dimensions=inner). */
const roomCenter = (): P => ({ x: (ROOM_ORIGIN.x + ROOM_W / 2) / 10, y: (ROOM_ORIGIN.y + ROOM_D / 2) / 10 });

let roGuard: Awaited<ReturnType<typeof readonlyGuard>> | null = null;
let finalChanged = false;
// фаза check (без записей): дамп модели dev-объекта и канон-дифф vs бэкап
if (process.argv[2] === "check") {
  const ids = probeWriteEnv();
  const backupPath = backupPathOf(ids.objectId);
  if (!existsSync(backupPath)) { console.error("нет бэкапа — check невозможен"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);  writeFileSync(join(TMP, `495-check-${Date.now()}.json`), JSON.stringify(got.model, null, 1) + "\n");
  const diff = canonDiffStrict(canon(backup.model), canon(got.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных ${diff.slopes}, projection ${diff.projections}, иных путей ${diff.other.length}`);
  for (const p of diff.other) console.log(`OTHER: ${p}`);
  await closeBrowser().catch(() => {});
  process.exit(diff.other.length === 0 && diff.slopes <= 16 ? 0 : 1);
}
// фаза cleanup-walls (зачистка): project_open → стены СВОЕЙ временной комнаты
// из журнала (room_id → rooms2[].edges[].pid — pid это id стены модели) →
// wall_delete → save → reopen → канон-дифф vs бэкап. Выбор — только по журналу.
if (process.argv[2] === "cleanup-walls") {
  const ids = probeWriteEnv();
  const backupPath = backupPathOf(ids.objectId);
  if (!existsSync(backupPath)) { console.error("нет бэкапа — cleanup невозможен"); process.exit(1); }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel;
  roGuard = await readonlyGuard(ctx.session(), ids.readonlyId, ids.readonlyPlanId, readonlyRefPath(ids.readonlyId, ids.readonlyPlanId));
  await roGuard.assertUnchanged("cleanup-before");
  const files = readdirSync(TMP).filter((f) => /^495-captured-etalon-.*\.json$/.test(f)).sort();
  if (files.length === 0) { console.error("журнал не найден — cleanup по журналу невозможен, СТОП"); await closeBrowser().catch(() => {}); process.exit(1); }
  const j = JSON.parse(readFileSync(join(TMP, files[files.length - 1]!), "utf8")) as Journal;
  console.log(`журнал: ${files[files.length - 1]}, room_id ${j.room_id ? "есть" : "нет"}, стен в журнале ${j.wall_site_ids.length}`);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  // стены временной комнаты: room_id из журнала → edges[].pid (id стены модели);
  // журнала стен недостаточно (прогон 2 писал журнал после рефакторинга без стен) —
  // дополнение журнала по room_id (происхождение: комната пробы, созданная этой пробой)
  let wallIds = [...j.wall_site_ids];
  if (j.room_id) {
    const raw: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
    const room = ((raw.model["rooms2"] ?? {}) as Record<string, { edges?: Array<{ pid?: string }> }>)[j.room_id];
    const pids = [...new Set((room?.edges ?? []).map((e) => e.pid).filter((p): p is string => typeof p === "string" && p !== ""))];
    journal = { ...j, wall_site_ids: [...new Set([...wallIds, ...pids])] };
    journalWrite();
    wallIds = journal.wall_site_ids;
    console.log(`журнал дополнен по room_id: стен ${wallIds.length}`);
  }
  if (wallIds.length === 0) {
    console.log("стен пробы в модели нет — зачистка не требуется");
  } else {
    for (let i = 0; i < wallIds.length; i++) {
      const r = await call("wall_delete", { wall_id: wallIds[i] }) as Record<string, unknown>;
      console.log(`wall_delete #${i + 1}: ключи ответа: ${Object.keys(r).sort().join(",")}`);
    }
    const s = await call("project_save", {}) as { verified?: boolean };
    console.log(`save: verified=${String(s["verified"])}`);
    if (s["verified"] !== true) { console.error("save не verified — СТОП"); await closeBrowser().catch(() => {}); process.exit(1); }
  }
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  writeFileSync(join(TMP, `495-cleanup-${Date.now()}.json`), JSON.stringify(got.model, null, 1) + "\n");
  const diff = canonDiffStrict(canon(backup.model), canon(got.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных ${diff.slopes}, projection ${diff.projections}, иных путей ${diff.other.length}`);
  for (const p of diff.other) console.log(`OTHER: ${p}`);
  await closeBrowser().catch(() => {});
  process.exit(diff.other.length === 0 && diff.slopes <= 16 ? 0 : 1);
}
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
  await roGuard.assertUnchanged("before");

  // текущее состояние == бэкапу (пустые цели гарантированы)
  const current: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const curSame = sig(current.model) === sig(backup.model);
  check(curSame, `сопоставление до записи: dev-объект == бэкап (${curSame ? "OK" : "РАСХОЖДЕНИЕ"})`);
  if (!curSame) throw new Error("dev-объект не совпадает с бэкапом — СТОП до записи");

  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await call("render_plan", {});
  await assertEditorPlanMatch(editorOf(), ids.planId);
  check(true, "открытие + render_plan + гард плана");

  // ---------- временная комната (журнал ID до записи) ----------
  const addRes = await call("room_add_rect", {
    origin: ROOM_ORIGIN, width: ROOM_W, depth: ROOM_D, wall_thickness: 100,
  }) as { entity?: { rooms?: unknown[]; walls?: Array<{ site_id?: string }> } };
  const wallIds = ((addRes["entity"] ?? {})["walls"] ?? [])
    .map((w) => (w as { site_id?: string })["site_id"])
    .filter((s): s is string => typeof s === "string" && s !== "");
  check(wallIds.length >= 3, `room_add_rect: стены созданы (${wallIds.length}, site_id в журнале)`);
  if (wallIds.length < 3) throw new Error("room_add_rect не вернул site_id стен — СТОП (мутация без ID)");
  // журнал ДО записи (правило 486: журнал пишется до каждого save)
  journal = { wall_site_ids: wallIds };
  journalWrite();
  const saveVerified = async (tag: string): Promise<void> => {
    const s = await guardedSave(roGuard!, async () => call("project_save", {}))(tag) as { verified?: boolean };
    check(s["verified"] === true, `save (${tag}): verified=${String(s["verified"])}`);
    if (s["verified"] !== true) throw new Error(`save (${tag}) не verified — СТОП`);
  };
  await saveVerified("temp-room");
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  await assertEditorPlanMatch(editorOf(), ids.planId);
  // база «клики не сохранялись»: сервер сразу после сохранения временной комнаты
  // (само создание комнаты — легитимное отличие от бэкапа; сверка идёт с ЭТОЙ базой)
  const mid0: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  writeFileSync(join(TMP, `495-mid0-${runN}.json`), JSON.stringify(mid0.model, null, 1) + "\n");

  // rooms2-ключ временной комнаты — по ЕЁ СОБСТВЕННОМУ внутреннему контуру
  // (создан этой пробой; совпадение всех вершин с допуском 0.5 см), не поиск
  // по чужой геометрии; ключ в журнал до любых кликов
  const wsModel = ((ctx as unknown as { workspaceOrNull: { model: Model } | null }).workspaceOrNull!.model) as Model;
  const rooms2Now = (wsModel.rooms2 ?? {}) as Record<string, Record<string, unknown>>;
  const innerCm = [
    { x: ROOM_ORIGIN.x / 10, y: ROOM_ORIGIN.y / 10 },
    { x: (ROOM_ORIGIN.x + ROOM_W) / 10, y: ROOM_ORIGIN.y / 10 },
    { x: (ROOM_ORIGIN.x + ROOM_W) / 10, y: (ROOM_ORIGIN.y + ROOM_D) / 10 },
    { x: ROOM_ORIGIN.x / 10, y: (ROOM_ORIGIN.y + ROOM_D) / 10 },
  ];
  const samePt = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5;
  let rid: string | null = null;
  for (const [key, r] of Object.entries(rooms2Now)) {
    const poly = (r["polygon"] ?? []) as Array<{ x: number; y: number }>;
    if (poly.length !== innerCm.length) continue;
    // обход с любой вершины, любое направление
    for (const rev of [false, true]) {
      const pts = rev ? [...poly].reverse() : poly;
      let ok = true;
      for (let off = 0; off < 4; off++) {
        let all = true;
        for (let i = 0; i < 4; i++) {
          if (!samePt(pts[(i + off) % 4]!, innerCm[i]!)) { all = false; break; }
        }
        if (all) { ok = true; off = 4; } else { ok = false; }
      }
      if (ok) { rid = key; break; }
    }
    if (rid) break;
  }
  check(rid !== null, "rooms2-ключ временной комнаты найден по её контуру (в журнале)");
  if (!rid) throw new Error("rooms2-ключ временной комнаты не найден — СТОП");
  const rid2: string = rid;
  journal = { ...journal, room_id: rid2 };
  journalWrite();
  const page = editorOf()!.page;

  // ---------- съём эталонов кликом (клики на сервер не сохраняются) ----------
  for (const kind of CAP_KEYS) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(4000);
    await switchSheet(page, SHEET);
    const pick = await pickTool(page, kind);
    if (pick !== "ok") {
      check(false, `${kind}: выбор инструмента не удался (${pick}) — пропуск без записи`);
      continue;
    }
    const before = await pageCaps(page, rid);
    await clickAt(page, roomCenter());
    await escape(page);
    const after = await pageCaps(page, rid);
    const liveBefore = before.filter((e) => e["exist"] === true).length;
    const liveAfter = after.filter((e) => e["exist"] === true).length;
    check(liveAfter > liveBefore, `${kind}: клик создал запись стяжки (exist:true ${liveBefore} → ${liveAfter})`);
    // черновик эталона — сырые записи ВНЕ git (tmp), с _source
    const live = after.filter((e) => e["exist"] === true);
    const draft = {
      _source: { probe: "scripts/probes/495-cap-etalon.ts", run: runN, date: new Date().toISOString(), tool: kind, sheet: SHEET, note: "клик apply-инструмента на временной комнате dev-объекта; raw project.copy('server').rooms2[].caps; в tests/fixtures переносится обезличенным/синтетическим" },
      caps: live,
    };
    writeFileSync(join(TMP, `495-etalon-${kind}.json`), JSON.stringify(draft, null, 1) + "\n");
    const fields = live.length > 0 ? Object.keys(live[0]!).sort().join(",") : "(нет)";
    console.log(`${kind}: поля записи: ${fields}; черновик tmp/495-etalon-${kind}.json`);
  }

  // ---------- толщина через контекстное меню (подтверждение единиц height) ----------
  // ВАЖНО: без Enter — Enter после change-обработчика повторно читает УЖЕ
  // очищенное поле (обработчик делает val("")), inputValue("")=0 → ветка
  // удаления записи (прогон 2: запись стиралась). Значение — через change.
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(4000);
  await switchSheet(page, SHEET);
  if ((await pickTool(page, "cap_wet")) === "ok") {
    await clickAt(page, roomCenter());
    await escape(page);
    const liveBefore = (await pageCaps(page, rid)).filter((e) => e["exist"] === true).length;
    // правый клик по записи — контекстное меню #cm-floor-cap, поле height (см UI)
    await clickAt(page, roomCenter(), "right");
    const setH = await page.evaluate(({ selector, value }: { selector: string; value: string }) => {
      const el: any = document.querySelector(selector);
      if (!el || el.offsetParent === null) return false;
      el.focus();
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }, { selector: "#cm-floor-cap--height", value: "6.5" });
    if (setH) {
      await delay(700);
      const after = await pageCaps(page, rid);
      const live = after.filter((e) => e["exist"] === true);
      const heights = live.map((e) => e["height"]);
      check(liveBefore === 1 && live.length === 1 && heights[0] === 6.5,
        `контекстное меню height=6.5 (см UI): height записи 6.5 см → 65 мм (было ${liveBefore}, стало ${live.length}, значения: ${heights.map(String).join(",")})`);
      const draft = {
        _source: { probe: "scripts/probes/495-cap-etalon.ts", run: runN, date: new Date().toISOString(), tool: "cm-floor-cap--height=6.5", sheet: SHEET, note: "толщина через контекстное меню — единицы height записи (см модели); change без Enter" },
        caps: live,
      };
      writeFileSync(join(TMP, "495-etalon-height-context-menu.json"), JSON.stringify(draft, null, 1) + "\n");
    } else {
      check(false, "контекстное меню стяжки не открылось — единицы height подтверждены только бандлом");
    }
  }
  await escape(page);

  // ---------- КОНТРОЛЬ: клики не сохранялись — сервер == базе «после комнаты» ----------
  const mid: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  writeFileSync(join(TMP, `495-mid-${runN}.json`), JSON.stringify(mid.model, null, 1) + "\n");
  const midDiff = canonDiffStrict(canon(mid0.model), canon(mid.model));
  console.log(`контроль (сервер после кликов vs база «после комнаты»): всего ${midDiff.all}, иных путей ${midDiff.other.length}${midDiff.other.length > 0 ? `: ${midDiff.other.slice(0, 5).join("; ")}` : ""}`);
  check(midDiff.other.length === 0, "контроль: сервер после кликов == базе (клики не сохранялись)");

  // ---------- откат: удалить временную комнату по журналу ----------
  const created: ProbeCreated[] = journal.wall_site_ids.map((id) => ({ kind: "wall", siteId: id }));
  await deleteWallsBySiteIds({ call, created, ownRoomIds: [], save: async () => {}, log: (l) => console.log(`restore: ${l.slice(0, 200)}`) });
  const remaining = created.length;
  check(remaining === 0, `временная комната: стены удалены по журналу (осталось ${remaining})`);
  await saveVerified("cleanup");
  await delay(5500);
  await call("project_open", { object_id: ids.objectId, plan_id: ids.planId });
  const got: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  writeFileSync(join(TMP, `495-final-${runN}.json`), JSON.stringify(got.model, null, 1) + "\n");
  const diff = canonDiffStrict(canon(backup.model), canon(got.model));
  console.log(`канон-дифф vs бэкап: всего ${diff.all}, скатных ${diff.slopes}, projection ${diff.projections}, иного ${diff.other.length}`);
  check(diff.other.length === 0, `канон-дифф: иного (не скаты/projection) нет${diff.other.length > 0 ? `: ${diff.other.slice(0, 5).join("; ")}` : ""}`);
  check(diff.slopes <= 16, `канон-дифф: скатных заглушек ${diff.slopes} (допуск ≤ 16)`);
} catch (e) {
  console.error("ERROR:", String((e as Error).message).slice(0, 300));
  exitCode = 1;
  try {
    const ids = probeWriteEnv();
    const backupPath = backupPathOf(ids.objectId);
    if (existsSync(backupPath)) {
      const after = await loadModel(ctx.session(), ids.objectId, ids.planId);
      const bm = (JSON.parse(readFileSync(backupPath, "utf8")) as LoadedModel).model as Model;
      const diff = canonDiffStrict(canon(bm), canon(after.model as Model));
      console.error(`sig (catch) vs backup: всего ${diff.all}, иного ${diff.other.length}`);
    }
  } catch (ce) { console.error("sig (catch) недоступен:", String((ce as Error).message).slice(0, 150)); }
  // catch: зачистка своих стен по журналу (если комната осталась)
  try {
    if (journal.wall_site_ids.length > 0) {
      const ids = probeWriteEnv();
      const created: ProbeCreated[] = journal.wall_site_ids.map((id) => ({ kind: "wall", siteId: id }));
      await deleteWallsBySiteIds({ call, created, ownRoomIds: [], save: async () => {}, log: (l) => console.error(`catch-restore: ${l.slice(0, 200)}`) });
      if (created.length === 0) {
        const s = await call("project_save", {}) as { verified?: boolean };
        console.error(`catch: save verified=${String(s["verified"])}`);
      }
    }
  } catch (ce) { console.error("catch-restore не удался:", String((ce as Error).message).slice(0, 200)); }
} finally {
  try {
    if (roGuard !== null) finalChanged = await roGuard.checkFinal("итог");
  } catch (fe) { console.error("finally НЕ УДАЛСЯ:", String((fe as Error).message).slice(0, 300)); exitCode = 1; }
  await closeBrowser().catch(() => {});
}
console.log("EXIT:", finalExitCode(exitCode, finalChanged));
process.exit(finalExitCode(exitCode, finalChanged));
