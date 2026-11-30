// 503/504: живая проба переносимости/выбора планировки — ТОЛЬКО ЧТЕНИЕ
// (project_open, render_plan, GET-модели; никаких записей на сайт, никаких
// новых проектов). Проверяется (этап 504 — привязка plan_id к объекту):
//   0) гард пары dev-объекта (GET) и sig (канон probe-sig) dev-объекта и
//      READONLY-объекта до/после равны (расхождение READONLY — СТОП, код 3);
//   а) cookie на чужой объект + ЯВНЫЙ plan_id — проект открывается
//      (ложного NOT_FOUND больше нет), render_plan → PNG: печатаются ТОЛЬКО
//      размер файла и доля не-белых пикселей (порог > 1%); файл не открывается;
//   б) переоткрытие БЕЗ plan_id — план из cookie (печать только да/нет),
//      затем render_plan;
//   в) project_open с ЗАВЕДОМО чужим plan_id (взят из перечня той же сессии,
//      не READONLY-план) — отказ (NOT_FOUND).
// ID — ТОЛЬКО из env (в файлы, коммиты и git-отчёты не пишутся):
//   REMPLANNER_PROBE_OBJECT_ID REMPLANNER_PROBE_PLAN_ID
//   REMPLANNER_PROBE_READONLY_ID REMPLANNER_PROBE_READONLY_PLAN_ID
//   REMPLANNER_PROBE_RUN_N=<номер прогона> (лог .orca-reports/tmp/504-<n>.log,
//   stdout и файл пишут одни и те же строки белого списка — 473 №1).
// Вывод — белый список (счётчики/статусы/размеры, совпадения id — да/нет),
// сырой HTML/JSON сайта не печатается. Гарды пары объект/план — probe-guard.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeBrowser } from "../../src/browser.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { loadModel, fetchPlannerPage, type LoadedModel } from "../../src/api.ts";
import { parsePlanListing } from "../../src/variants.ts";
import { gitRepoRoot } from "../../src/repo-root.ts";
import { sig } from "./probe-sig.ts";
import { assertTargetPair, probeWriteEnv, finalExitCode } from "./probe-guard.ts";

const runN = process.env["REMPLANNER_PROBE_RUN_N"] ?? "";
if (!/^\d+$/.test(runN)) {
  console.error("нужен REMPLANNER_PROBE_RUN_N=<номер прогона> — лог пишется по номеру, не перезаписывается");
  process.exit(1);
}
const ROOT_DIR = (): string => {
  const root = gitRepoRoot();
  if (!root) throw new Error("корень репо не найден (git недоступен) — пробы нельзя адресовать");
  return root;
};
mkdirSync(join(ROOT_DIR(), ".orca-reports/tmp"), { recursive: true });
const LOG = join(ROOT_DIR(), ".orca-reports/tmp", `504-${runN}.log`);
writeFileSync(LOG, `# 504 probe ${runN} ${new Date().toISOString()} GET+open+render only\n`);
const log = (s: string): void => {
  appendFileSync(LOG, s + "\n");
  console.log(s);
};
setTimeout(() => { console.error("WATCHDOG"); process.exit(90); }, 14 * 60_000).unref();

// ---------- минимальный декодер PNG (8 бит, без interlace, colorType 2/6):
// нужны только доля не-белых пикселей и размеры — без image-зависимостей.
type Png = { width: number; height: number; bpp: number; data: Buffer };
function decodePng(buf: Buffer): Png {
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error("png: сигнатура");
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (pos_ok(pos)) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8]!;
      colorType = body[9]!;
      interlace = body[12]!;
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") break;
    pos += 12 + len;
  }
  function pos_ok(p: number): boolean { return p + 8 <= buf.length; }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`png: неподдерживаемый формат (depth=${bitDepth}, interlace=${interlace})`);
  if (colorType !== 6 && colorType !== 2) throw new Error(`png: colorType ${colorType} не поддержан`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]!;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[rp++]!;
      const left = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const up = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const ul = y > 0 && x >= bpp ? out[(y - 1) * stride + x - bpp]! : 0;
      let v: number;
      if (filter === 0) v = rawByte;
      else if (filter === 1) v = rawByte + left;
      else if (filter === 2) v = rawByte + up;
      else if (filter === 3) v = rawByte + ((left + up) >> 1);
      else v = rawByte + paeth(left, up, ul);
      out[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, bpp, data: out };
}

/** Доля не-белых пикселей (0..1): белый — r,g,b ≥ 246 (альфа 0 = белый). */
function nonWhiteFraction(png: Png): number {
  const total = png.width * png.height;
  let non = 0;
  for (let i = 0; i < total; i++) {
    const o = i * png.bpp;
    const a = png.bpp === 4 ? png.data[o + 3]! : 255;
    const white = a === 0 || (png.data[o]! >= 246 && png.data[o + 1]! >= 246 && png.data[o + 2]! >= 246);
    if (!white) non++;
  }
  return non / total;
}

type TextContent = { content: Array<{ type: string; text?: string; data?: string }> };
const text = (r: unknown): string =>
  ((r as TextContent).content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
const imageOf = (r: unknown): { data: string; mimeType: string } | null => {
  const img = ((r as TextContent).content ?? []).find((c) => c.type === "image");
  return img ? { data: img.data ?? "", mimeType: (img as { mimeType?: string }).mimeType ?? "image/png" } : null;
};

let exitCode = 0;
const check = (ok: boolean, msg: string): void => { log(`${ok ? "PASS" : "FAIL"}: ${msg}`); if (!ok) exitCode = 1; };

try {
  const ids = probeWriteEnv();
  const ctx = new ServerContext();
  const server = buildServer(ctx);
  const client = new Client({ name: "504-plan-binding-live", version: "0.0.0" });
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(tb), client.connect(ta)]);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ json: Record<string, unknown>; image: { data: string; mimeType: string } | null; isError: boolean }> => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
    const content = (res as TextContent).content ?? [];
    const img = content.find((c) => c.type === "image");
    return {
      json: JSON.parse(content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("") || "{}") as Record<string, unknown>,
      image: img ? { data: (img as { data?: string }).data ?? "", mimeType: (img as { mimeType?: string }).mimeType ?? "image/png" } : null,
      isError: (res as { isError?: boolean }).isError === true,
    };
  };

  // Гард пары dev-объекта (GET, только чтение; echo пары проверяется гардом)
  const devBefore: LoadedModel = await assertTargetPair(ctx.session(), ids.objectId, ids.planId);
  log("pair_guard: ok");

  // sig до (READONLY — отдельный GET)
  const roBefore: LoadedModel = await loadModel(ctx.session(), ids.readonlyId, ids.readonlyPlanId);
  const devSigBefore = sig(devBefore.model);
  const roSigBefore = sig(roBefore.model);

  const cookieStatus = (): string => {
    const s = ctx.session();
    const val = (name: string): string =>
      (s.cookies as { name: string; value: string }[]).find((c) => c.name === name)?.value ?? "";
    return `object_id_match=${val("object_id") === ids.objectId ? "yes" : "no"} object_plan_id_present=${val("object_plan_id") !== "" ? "yes" : "no"}`;
  };
  const renderAndReport = async (tag: string): Promise<void> => {
    const rendered = await call("render_plan", {});
    if (rendered.isError || !rendered.image) {
      const code = typeof rendered.json["code"] === "string" ? rendered.json["code"] : "unknown";
      log(`render_plan[${tag}]: error code=${code}`);
      throw new Error(`render_plan[${tag}] не отдал PNG`);
    }
    const pngBuf = Buffer.from(rendered.image.data, "base64");
    writeFileSync(join(ROOT_DIR(), ".orca-reports/tmp", `504-render-${runN}-${tag}.png`), pngBuf);
    const png = decodePng(pngBuf);
    const frac = nonWhiteFraction(png);
    log(`png_size[${tag}]: ${pngBuf.length}`);
    log(`png_pixels[${tag}]: ${png.width}x${png.height}`);
    log(`nonwhite_frac[${tag}]: ${(frac * 100).toFixed(2)}%`);
    check(frac > 0.01, `nonwhite>1%[${tag}]: ${frac > 0.01 ? "yes" : "no"}`);
    check(rendered.image.mimeType === "image/png", `mime[${tag}]: image/png`);
  };
  /** project_open с разбором ошибки в белый список; возвращает план из ответа. */
  const openProject = async (tag: string, args: Record<string, unknown>): Promise<{ ok: boolean; planId: string; code: string; warnings: number }> => {
    const res = await call("project_open", args);
    if (res.isError) {
      const code = typeof res.json["code"] === "string" ? res.json["code"] : "unknown";
      log(`project_open[${tag}]: error code=${code}`);
      return { ok: false, planId: "", code, warnings: 0 };
    }
    const planId = String((res.json["project"] as Record<string, unknown> | undefined)?.["planId"] ?? "");
    const warnings = (res.json["warnings"] ?? []) as unknown[];
    log(`project_open[${tag}]: ok (warnings_count=${warnings.length})`);
    return { ok: true, planId, code: "", warnings: warnings.length };
  };

  log(`cookie_before: ${cookieStatus()}`);

  // Заведомо чужой plan_id для (в): из перечня страницы (cookie-объект).
  // САМ перечень привязкой не служит (504) — только выбор чужого id.
  let foreignPlan = "";
  {
    const html = await fetchPlannerPage(ctx.session(), ids.objectId);
    const listing = parsePlanListing(html);
    foreignPlan = listing.plans.map((p) => p.plan_id).find((id) => id !== ids.planId && id !== ids.readonlyPlanId) ?? "";
    log(`foreign_plan_source: listing plans_count=${listing.plans.length} found=${foreignPlan !== "" ? "yes" : "no"}`);
  }

  // (а) cookie на чужой объект + ЯВНЫЙ plan_id — должен открыться (504)
  const warm = await openProject("explicit", { object_id: ids.objectId, plan_id: ids.planId });
  if (!warm.ok) {
    check(false, "scenario_a_open: no (ложный NOT_FOUND воспроизвёлся?)");
  } else {
    check(warm.planId === ids.planId, `plan_open[explicit]: ${warm.planId === ids.planId ? "yes" : "no"}`);
    log(`cookie после (а): ${cookieStatus()}`);
    await renderAndReport("a");
  }

  // (б) переоткрытие БЕЗ plan_id — план из cookie (да/нет); к этому моменту
  // редактор уже открыт render_plan'ом (а)
  const opened = await openProject("no-plan", { object_id: ids.objectId });
  if (!opened.ok) {
    check(false, "scenario_b_open: no (см. код ошибки выше)");
  } else {
    log(`cookie перед (б): ${cookieStatus()}`);
    check(opened.planId === ids.planId, `plan_match[no-plan]: ${opened.planId === ids.planId ? "yes" : "no"}`);
    await renderAndReport("b");
  }

  // (г) 505 №8: повторное открытие при УЖЕ ОТКРЫТОМ редакторе (после render_plan (б)) —
  // та же пара с явным plan_id: проект открывается, редактор прежней пары закрывается
  const reopened = await openProject("reopen-editor", { object_id: ids.objectId, plan_id: ids.planId });
  if (reopened.ok) {
    check(reopened.planId === ids.planId, `plan_match[reopen-editor]: ${reopened.planId === ids.planId ? "yes" : "no"}`);
  } else {
    check(false, `scenario_reopen_editor_open: no (code=${reopened.code})`);
  }

  // (в) заведомо чужой plan_id — отказ
  if (foreignPlan !== "") {
    const foreign = await openProject("foreign", { object_id: ids.objectId, plan_id: foreignPlan });
    check(!foreign.ok && foreign.code === "NOT_FOUND", `foreign_plan_rejected: ${!foreign.ok && foreign.code === "NOT_FOUND" ? "yes" : "no"} (code=${foreign.code || "ok"})`);
  } else {
    log("foreign_plan_rejected: skipped (в перечне нет чужого плана)");
  }

  // sig после (GET): dev и READONLY
  const devAfter: LoadedModel = await loadModel(ctx.session(), ids.objectId, ids.planId);
  const roAfter: LoadedModel = await loadModel(ctx.session(), ids.readonlyId, ids.readonlyPlanId);
  check(sig(devAfter.model) === devSigBefore, `sig dev до/после: ${sig(devAfter.model) === devSigBefore ? "equal" : "CHANGED"}`);
  const roChanged = sig(roAfter.model) !== roSigBefore;
  check(!roChanged, `sig readonly до/после: ${roChanged ? "CHANGED" : "equal"}`);
  if (roChanged) {
    log("READONLY: CHANGED — СТОП-ПРАВИЛО (эскалация координатору)");
    await closeBrowser().catch(() => {});
    process.exit(3);
  }
  await closeBrowser().catch(() => {});
} catch (e) {
  // 505 №2 (blocker): наружу — только имя и код ошибки; сообщение исключения
  // сайта может содержать URL с токенами сессии, сырой текст не печатается
  const errCode = (e as { code?: unknown } | null)?.code;
  log(`ERROR: ${e instanceof Error ? e.name : "ошибка"}${typeof errCode === "string" ? ` code=${errCode}` : ""}`);
  console.error(`ERROR: ${e instanceof Error ? e.name : "ошибка"}`);
  await closeBrowser().catch(() => {});
  process.exit(1);
}
await closeBrowser().catch(() => {});
process.exit(finalExitCode(exitCode, false));
