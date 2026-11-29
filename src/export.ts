import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Download, Page } from "playwright-core";
import { EXPORTS_DIR } from "./config.ts";
import { ensurePrivateDir, writePrivateFile } from "./fs-safe.ts";
import { McpError } from "./errors.ts";
import { assertRootedDirStillInside, planFileError, resolveRootedPath } from "./paths-root.ts";
import { assertSafeEditorString } from "./model/strings.ts";
import { switchSheetInPage } from "./editor/adapter.ts";

// Этап 433: экспорт чертежей для бригады — PDF-альбом и PNG листа через
// клиентский $Printer редактора (механика доказана пробой 430d, отчёт
// .orca-reports/430-pro-scout.md п.2). Инструменты: project_export_pdf /
// project_export_png (PRO — реестр src/server/pro.ts, coverage §3).
//
// PDF: клиентский рендер страниц (SVG→jsPDF) + ВРЕМЕННАЯ запись на сервер
// (чанки POST /setup/api/planner/pdf_file_api/, затем GET pdf_download —
// endpoint временный, после скачивания файл на сервере не остаётся).
// PNG: полностью клиентский ($Printer.png()), на сервер не пишет.
//
// $Printer.on() (бандл 769) СБРАСЫВАЕТ print у всех планов и заполняет из
// checkedPages (getPlans_Checked); выбор «всего» — allPlans=1, checkedPages=[0]
// (getPlans_Current — редактор сам помечает непустые листы). Поэтому проверка
// аргументов до evaluate, а пустой список листов — отказ до редактора
// (провал 430c: 0 страниц → 0 запросов → download не приходит).

/**
 * Ключи листов $Printer.plans бандла 429 (769), сверены с бандлом на этапе 433:
 * класс Printer, plans=[{n,ru,sys,print}]. Порядок — как в бандле.
 */
export const PRINTER_SHEETS: readonly { key: string; title: string; n: number }[] = [
  { key: "a", title: "Исходный план", n: 1 },
  { key: "b", title: "Демонтаж", n: 2 },
  { key: "c", title: "Перегородки", n: 3 },
  { key: "rooms", title: "Помещения", n: 4 },
  { key: "radiators", title: "Отопление", n: 5 },
  { key: "furniture", title: "Мебель", n: 6 },
  { key: "santeh", title: "Сантехника", n: 7 },
  { key: "water", title: "Водоснабжение", n: 8 },
  { key: "sockets", title: "Розетки", n: 9 },
  { key: "light", title: "Освещение", n: 10 },
  { key: "light_connections", title: "Выключатели", n: 11 },
  { key: "warm_floor", title: "Теплые полы", n: 12 },
  { key: "conditioners", title: "Кондиционеры", n: 13 },
  { key: "shield", title: "Электрощиток", n: 24 },
  { key: "security", title: "Безопасность", n: 23 },
  { key: "ventilation", title: "Вентиляция", n: 22 },
  { key: "cables", title: "Электропроводка", n: 14 },
  { key: "floor", title: "Напольные покрытия", n: 15 },
  { key: "walls", title: "Отделка стен", n: 16 },
  { key: "ceiling", title: "Потолки", n: 17 },
  { key: "hydroisolation", title: "Гидроизоляция", n: 18 },
  { key: "isolation", title: "Звукоизоляция", n: 19 },
  { key: "plaster", title: "Штукатурка", n: 20 },
  { key: "floor_cap", title: "Стяжка", n: 21 },
  { key: "projections", title: "Развертки стен", n: 0 },
];

export const PRINTER_SHEET_KEYS: readonly string[] = PRINTER_SHEETS.map((s) => s.key);

export type ExportPdfArgs = {
  sheets?: string[];
  orientation?: "p" | "l";
  cover?: { title?: string; author?: string };
  legends?: boolean;
  out_path?: string;
  /** Таймаут ожидания download (мс); по умолчанию 6 минут (проба 430d). */
  timeoutMs?: number;
};

export type ExportPngArgs = {
  sheet?: string;
  out_path?: string;
  timeoutMs?: number;
};

export type ExportFileResult = {
  /** Абсолютный путь файла (каталог экспорта MCP). */
  path: string;
  /** Путь относительно корня exports. */
  relative: string;
  bytes: number;
  /** Число страниц PDF (парсинг /Type /Page); null — не удалось разобрать. */
  pages: number | null;
  /** Листы, реально попавшие в файл (ключи $Printer.plans). */
  sheets: string[];
  /** PNG: размеры из IHDR (для PDF — отсутствует). */
  png?: { width: number | null; height: number | null };
  /** Имя файла, предложенное браузером (download.suggestedFilename). */
  suggested_filename: string;
};

const PDF_DOWNLOAD_TIMEOUT_MS = 6 * 60_000;
const PNG_TIMEOUT_MS = 2 * 60_000;

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40) || "plan";
}

/** Сигнатура PDF: первые байты "%PDF-". */
export function pdfMagic(buf: Buffer): boolean {
  return buf.length > 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-";
}

/** Число страниц PDF парсингом объектов /Type /Page (не /Pages) — без зависимостей. */
export function pdfPageCount(buf: Buffer): number | null {
  try {
    const text = buf.toString("latin1");
    const matches = text.match(/\/Type\s*\/Page(?![sA-Za-z0-9_])/g);
    return matches && matches.length > 0 ? matches.length : null;
  } catch {
    return null;
  }
}

/** Сигнатура PNG и размеры из IHDR (без зависимостей). */
export function pngInfo(buf: Buffer): { magic: boolean; width: number | null; height: number | null } {
  const magic = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!magic || buf.length < 24) return { magic, width: null, height: null };
  // IHDR: 8 байт подпись + 4 длина + 4 "IHDR", затем width/height big-endian
  if (buf.subarray(12, 16).toString("latin1") !== "IHDR") return { magic, width: null, height: null };
  return { magic, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * Путь сохранения экспорта: out_path — относительно корня exports
 * (~/.remplanner-mcp/exports, рядом с plans/renders; та же политика B3/B4,
 * src/paths-root.ts); по умолчанию <object_id>-<дата>.<ext> в корне exports.
 * Расширение должно совпадать с форматом; .., ~/…, symlink — отказ.
 */
export function resolveExportPath(input: string | undefined, ext: "pdf" | "png", objectId: string): { absolute: string; relative: string; realRoot: string } {
  if (input === undefined || input.trim() === "") {
    ensurePrivateDir(EXPORTS_DIR);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return { absolute: join(EXPORTS_DIR, `${sanitize(objectId)}-${stamp}.${ext}`), relative: `${sanitize(objectId)}-${stamp}.${ext}`, realRoot: EXPORTS_DIR };
  }
  // resolveRootedPath сам создаёт корень (0700) и проверяет symlink/.. (как plans)
  const resolved = resolveRootedPath(input, EXPORTS_DIR, { ext: `.${ext}`, label: "exports" });
  return { absolute: resolved.absolute, relative: resolved.relative, realRoot: resolved.realRoot };
}

type PrinterSetup = {
  hasPrinter: boolean;
  hasProject: boolean;
  isEmpty: boolean;
};

/** Предполёт: $Printer есть, проект не пуст (бандл: on() при пустом проекте
 *  только показывает warning — download не будет, отказываемся сразу). */
async function printerPreflight(page: Page): Promise<void> {
  const state = await page.evaluate((): PrinterSetup => {
    const w = window as unknown as {
      $Printer?: unknown;
      WALLS?: { length?: () => number };
      PILLARS?: { length?: () => number };
    };
    const walls = typeof w.WALLS?.length === "function" ? w.WALLS.length() : 0;
    const pillars = typeof w.PILLARS?.length === "function" ? w.PILLARS.length() : 0;
    return {
      hasPrinter: typeof w.$Printer === "object" && w.$Printer !== null,
      hasProject: typeof w.WALLS === "object",
      isEmpty: walls === 0 && pillars === 0,
    };
  }).catch((e) => {
    throw new McpError("SITE_ERROR", `страница редактора не отвечает: ${String((e as Error).message).slice(0, 200)}`);
  });
  if (!state.hasProject || !state.hasPrinter) {
    throw new McpError("EDITOR_INCOMPATIBLE", "в странице редактора нет $Printer — экспорт недоступен (сайт обновился?)", {
      hint: "прогоните npm run test:contract и сверьте бандл (проба 430d, отчёт 430 п.2)",
    });
  }
  if (state.isEmpty) {
    throw new McpError("INVALID_ARGUMENT", "проект пуст (нет стен и колонн) — редактор не строит PDF/PNG", {
      hint: "добавьте стены (wall_add/room_add_rect) и повторите экспорт",
    });
  }
}

/** Диагностика сети PDF-фазы — в детали ошибки таймаута (как в пробе 430c/d). */
async function pdfNetStats(page: Page): Promise<{ pdf_file_api: number; pdf_download: number }> {
  try {
    return await page.evaluate(() => {
      const urls = performance.getEntriesByType("resource").map((e) => e.name);
      return {
        pdf_file_api: urls.filter((u) => /pdf_file_api/.test(u)).length,
        pdf_download: urls.filter((u) => /pdf_download/.test(u)).length,
      };
    });
  } catch {
    return { pdf_file_api: 0, pdf_download: 0 };
  }
}

/** $Printer.off() — вернуть редактор из режима печати при неудаче экспорта. */
async function printerOff(page: Page): Promise<void> {
  await page.evaluate(() => {
    const P = (window as unknown as { $Printer?: { off?: () => void } }).$Printer;
    try { P?.off?.(); } catch { /* уже выключен */ }
  }).catch(() => {});
}

/**
 * Экспорт PDF-альбома через $Printer (page.evaluate; механика 430d):
 * настройка планов (allPlans/checkedPages), опций (orientation/cover/author/
 * hideLegends), $Printer.on(), ожидание события download (saveAs редактора),
 * сохранение в каталог exports (0700/0600, атомарная запись — fs-safe).
 */
export async function exportEditorPdf(page: Page, args: ExportPdfArgs, objectId: string): Promise<ExportFileResult> {
  // 1. Аргументы — до редактора.
  const sheets = args.sheets;
  if (sheets !== undefined && sheets.length === 0) {
    throw new McpError("INVALID_ARGUMENT", "список листов пуст — уберите sheets (все непустые листы) или перечислите непустой список", {
      details: { valid_sheets: PRINTER_SHEET_KEYS },
    });
  }
  let requested: string[] | null = null;
  if (sheets !== undefined) {
    const unknown = sheets.filter((s) => !PRINTER_SHEET_KEYS.includes(s));
    if (unknown.length > 0) {
      throw new McpError("INVALID_ARGUMENT", `неизвестные листы: ${unknown.join(", ")}`, {
        hint: "ключи — из $Printer.plans бандла; полный список в details.valid_sheets",
        details: { unknown, valid_sheets: PRINTER_SHEET_KEYS },
      });
    }
    const dup = sheets.filter((s, i) => sheets.indexOf(s) !== i);
    if (dup.length > 0) {
      throw new McpError("INVALID_ARGUMENT", `листы перечислены повторно: ${[...new Set(dup)].join(", ")}`);
    }
    requested = [...sheets];
  }
  const title = args.cover?.title !== undefined ? assertSafeEditorString(args.cover.title, "cover.title") : undefined;
  const author = args.cover?.author !== undefined ? assertSafeEditorString(args.cover.author, "cover.author") : undefined;
  const dest = resolveExportPath(args.out_path, "pdf", objectId);

  // 2. Редактор готов? (редактор открывает ensureEditor — здесь только preflight)
  await printerPreflight(page);
  const timeoutMs = args.timeoutMs ?? PDF_DOWNLOAD_TIMEOUT_MS;

  // 3→4. Сначала подписка на download (событие не теряется), затем настройка
  //      $Printer и запуск on(); выбор листов читается из plansFinal (on()
  //      сбрасывает print и заполняет заново — бандл 430d).
  const dlPromise: Promise<Download | null> = page.waitForEvent("download", { timeout: timeoutMs }).catch(() => null);
  let setup: { checkedPages: unknown; selected: string[] };
  try {
    setup = await page.evaluate((a: { requested: string[] | null; orientation: "p" | "l"; title: string | null; author: string | null; legends: boolean | null }) => {
      const P = (window as unknown as { $Printer: Record<string, unknown> & { plans: { n: number; sys: string; print: boolean }[]; on: () => void } }).$Printer;
      P.orientation = a.orientation;
      if (a.author !== null) P.author = a.author;
      if (a.title !== null) {
        P.coverTitle = a.title;
        // титул рисуется только на обложке (addDocCover при this.cover) —
        // без выбора шаблона в диалоге ставим первый (бандл: pdf_cover_1.svg)
        if (!P.cover) P.cover = "pdf_cover_1.svg";
      }
      if (a.legends !== null) P.hideLegends = a.legends ? 0 : 1;
      P.allPlans = a.requested === null ? 1 : 0;
      if (a.requested === null) {
        P.checkedPages = [0];
      } else {
        const numbers: number[] = [];
        for (const key of a.requested) {
          const plan = P.plans.find((p) => p.sys === key);
          if (plan) numbers.push(plan.n);
        }
        P.checkedPages = numbers;
      }
      P.on();
      const selected = (P.plansFinal as { sys: string; print: boolean }[] | undefined ?? [])
        .filter((p) => p.print)
        .map((p) => p.sys);
      return { checkedPages: P.checkedPages, selected };
    }, { requested, orientation: args.orientation ?? "p", title: title ?? null, author: author ?? null, legends: args.legends ?? null });
  } catch (e) {
    await printerOff(page);
    throw new McpError("SITE_ERROR", `запуск экспорта не удался: ${String((e as Error).message).slice(0, 200)}`);
  }

  // 4. Ожидание download (saveAs редактора после pdf_download/merge).
  const download = await dlPromise;
  if (download === null) {
    await printerOff(page);
    const net = await pdfNetStats(page);
    throw new McpError("TIMEOUT", `редактор не отдал PDF за ${Math.round(timeoutMs / 1000)} с (download не получен)`, {
      hint: "повторите; при повторении проверьте, что проект открыт (project_open) и страница редактора активна; " +
        "прогон 430c показал: 0 запросов pdf_file_api = выбор листов не сработал",
      details: { checked_pages: setup.checkedPages, sheets: setup.selected, net, timeout_ms: timeoutMs },
    });
  }

  // 5. Запись в каталог exports (B3/B4: 0700/0600, атомарно, без symlink).
  let buf: Buffer;
  try {
    const tmp = await download.path();
    buf = readFileSync(tmp);
  } catch (e) {
    throw new McpError("SITE_ERROR", `файл download не читается: ${String((e as Error).message).slice(0, 200)}`);
  }
  if (!pdfMagic(buf)) {
    throw new McpError("SITE_ERROR", "полученный файл не похож на PDF (сигнатура %PDF- отсутствует)", {
      details: { bytes: buf.length, suggested_filename: download.suggestedFilename() },
    });
  }
  ensurePrivateDir(dirname(dest.absolute));
  try {
    // ревью 214 №3 (TOCTOU): повторная проверка корня до mkdir/chmod и записи
    assertRootedDirStillInside(dest, "exports");
    // подкаталоги внутри корня exports создаются (0700)
    ensurePrivateDir(dirname(dest.absolute));
    assertRootedDirStillInside(dest, "exports");
    writePrivateFile(dest.absolute, buf);
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, dest.relative, "export");
  }
  const pages = pdfPageCount(buf);
  return {
    path: dest.absolute,
    relative: dest.relative,
    bytes: buf.length,
    pages,
    sheets: setup.selected.length > 0 ? setup.selected : (requested ?? []),
    suggested_filename: download.suggestedFilename(),
  };
}

/**
 * Экспорт PNG листа через $Printer.png() (клиентский, на сервер не пишет):
 * переключение листа (как render_plan), png(), ожидание download, запись в
 * каталог exports.
 */
export async function exportEditorPng(page: Page, args: ExportPngArgs, objectId: string): Promise<ExportFileResult> {
  const dest = resolveExportPath(args.out_path, "png", objectId);
  await printerPreflight(page);
  const timeoutMs = args.timeoutMs ?? PNG_TIMEOUT_MS;

  // лист: переключение до png() — редактор рисует текущий план
  let sheetKey: string | null = null;
  if (args.sheet !== undefined) {
    if (!PRINTER_SHEET_KEYS.includes(args.sheet)) {
      throw new McpError("INVALID_ARGUMENT", `неизвестный лист: ${args.sheet}`, {
        hint: "ключи — из $Printer.plans бандла; полный список в details.valid_sheets",
        details: { valid_sheets: PRINTER_SHEET_KEYS },
      });
    }
    const done = await page.evaluate(switchSheetInPage, args.sheet).catch(() => null);
    if (done === null) {
      throw new McpError("INVALID_ARGUMENT", `лист плана «${args.sheet}» не найден в навигации редактора`);
    }
    sheetKey = args.sheet;
  }

  const dlPromise: Promise<Download | null> = page.waitForEvent("download", { timeout: timeoutMs }).catch(() => null);
  try {
    await page.evaluate(() => {
      const P = (window as unknown as { $Printer?: { png?: () => void } }).$Printer;
      P?.png?.();
    });
  } catch (e) {
    await printerOff(page);
    throw new McpError("SITE_ERROR", `запуск экспорта PNG не удался: ${String((e as Error).message).slice(0, 200)}`);
  }
  const download = await dlPromise;
  if (download === null) {
    await printerOff(page);
    throw new McpError("TIMEOUT", `редактор не отдал PNG за ${Math.round(timeoutMs / 1000)} с (download не получен)`, {
      hint: "повторите; проверьте, что страница редактора активна и не показывает модальное окно",
      details: { sheet: sheetKey, timeout_ms: timeoutMs },
    });
  }

  let buf: Buffer;
  try {
    const tmp = await download.path();
    buf = readFileSync(tmp);
  } catch (e) {
    throw new McpError("SITE_ERROR", `файл download не читается: ${String((e as Error).message).slice(0, 200)}`);
  }
  const info = pngInfo(buf);
  if (!info.magic) {
    throw new McpError("SITE_ERROR", "полученный файл не похож на PNG (сигнатура \\x89PNG отсутствует)", {
      details: { bytes: buf.length, suggested_filename: download.suggestedFilename() },
    });
  }
  ensurePrivateDir(dirname(dest.absolute));
  try {
    assertRootedDirStillInside(dest, "exports");
    ensurePrivateDir(dirname(dest.absolute));
    assertRootedDirStillInside(dest, "exports");
    writePrivateFile(dest.absolute, buf);
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, dest.relative, "export");
  }
  return {
    path: dest.absolute,
    relative: dest.relative,
    bytes: buf.length,
    pages: null,
    sheets: sheetKey !== null ? [sheetKey] : [],
    png: { width: info.width, height: info.height },
    suggested_filename: download.suggestedFilename(),
  };
}
