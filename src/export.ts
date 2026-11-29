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
// endpoint временный; файл отправляется на сервер сайта, срок его хранения
// на сервере НЕИЗВЕСТЕН — ревью 436 minor 9). PNG: полностью клиентский
// ($Printer.png()), на сервер не пишет.
//
// $Printer.on() (бандл 769) СБРАСЫВАЕТ print у всех планов и заполняет из
// checkedPages (getPlans_Checked) или сам (getPlans_Current); выбор «всего» —
// allPlans=1, checkedPages=[0]. on() запускает рендер страниц асинхронно
// (setTimeout), поэтому on() вызывается РОВНО ОДИН раз за операцию, после
// окончательного выбора листов, а подписка на download стоит ДО on()
// (ревью 436 №1: двойной on() = два цикла рендера и два download).
//
// Ревью 443 (fix-2, исправления):
// №1 — неопределённое завершение экспорта (таймаут download, сбой после запуска
//      рендера, неудачное восстановление настроек) помечает СТРАНИЦУ «загрязнённой»:
//      следующий экспорт её не переиспользует, а штатно закрывает редактор и
//      открывает заново (Workspace.prepareExportEditor) — поздний download
//      старого заказа не может попасть в новый заказ;
// №2 — блокировка уровня MCP-обработчика (withExportLock по workspace): охватывает
//      подготовку (normalize/restore/draw), оба снимка, запуск $Printer, ожидание
//      download и восстановление настроек — подготовка второго экспорта не меняет
//      страницу во время первого;
// №3 — умолчание листов сохраняет штатный отбор КОНКРЕТНЫХ щитов
//      (shield.shields[id] из getPlans_Current — только наполненные щиты) внутри
//      on(), дополняя только недостающие профильные листы;
// №4 — PNG подтверждает переход листа только штатным кликом пункта меню
//      (без запасного setPlanName — он подтверждает собственное присваивание).
//
// Ревью 436 (исправления):
// №1 — умолчание листов: редакторская эвристика (getPlans_Current) дополняется
//      профильными сущностями рабочей модели MCP (старый фонд radiator_old /
//      water / water_column_* с props.plan={a}), итоговые НОМЕРА передаются
//      явно (allPlans=0, checkedPages=[номера]);
// №3 — и умолчательное имя, и явный путь проходят resolveRootedPath; каталог
//      назначения создаётся только ПОСЛЕ повторной проверки границы (в
//      publishExport);
// №4 — настройки $Printer снимаются до операции и восстанавливаются после,
//      для нового PDF все параметры задаются явно (умолчания конструктора);
// №5 — флаг projections согласован с выбором/наличием данных;
// №6 — переключение листа PNG по СТАРЫМ именам навигации (getOldPlanName:
//      a→init, water→waterplan, …) со сверкой активного листа;
// №7 — эксклюзивный доступ к странице (мьютекс на страницу) + эпоха: download
//      после таймаута не может попасть в другой вызов;
// №10 — PNG принимается только полный (IHDR с положительными размерами + IEND),
//      ответ называет фактический активный лист;
// №11 — гард пустого проекта (стены/колонны) — только у PDF ($Printer.png()
//      такого гарда в бандле не имеет).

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
  /** Окно изоляции после таймаута (мс): опоздавший download потребляется
   *  и отменяется, чтобы не попасть в следующий вызов (№7). */
  isolateMs?: number;
};

export type ExportPngArgs = {
  sheet?: string;
  out_path?: string;
  timeoutMs?: number;
  /** См. ExportPdfArgs.isolateMs. */
  isolateMs?: number;
  /** Общий срок переключения листа (мс); по умолчанию PNG_SHEET_TIMEOUT_MS.
   *  Уменьшается только в юнит-тестах с управляемыми таймерами. */
  sheetTimeoutMs?: number;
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

/** Промежуточный результат экспорта: файл ещё НЕ записан (ревью 436 minor 8 —
 *  публикация после всех проверок, единая точка publishExport). */
export type ExportPrepared = {
  dest: { absolute: string; relative: string; realRoot: string };
  buffer: Buffer;
  pages: number | null;
  sheets: string[];
  png?: { width: number | null; height: number | null };
  suggested_filename: string;
};

const PDF_DOWNLOAD_TIMEOUT_MS = 6 * 60_000;
const PNG_TIMEOUT_MS = 2 * 60_000;
// M1 (448): общий срок переключения листа PNG (повторы отклонённого клика
// включительно); больше защитного таймера снятия plan_change у change_group (5 с)
const PNG_SHEET_TIMEOUT_MS = 20_000;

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

/** Сигнатура PNG, размеры из IHDR и завершающий IEND (без зависимостей). */
export function pngInfo(buf: Buffer): { magic: boolean; complete: boolean; width: number | null; height: number | null } {
  const magic = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  // полный файл заканчивается чанком IEND (ревью 436 minor 10: усечённый PNG — не успех)
  const complete = magic && buf.length >= 33 && buf.subarray(buf.length - 8, buf.length - 4).toString("latin1") === "IEND";
  if (!magic || buf.length < 24) return { magic, complete, width: null, height: null };
  // IHDR: 8 байт подпись + 4 длина + 4 "IHDR", затем width/height big-endian
  if (buf.subarray(12, 16).toString("latin1") !== "IHDR") return { magic, complete, width: null, height: null };
  return { magic, complete, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * Путь сохранения экспорта: out_path — относительно корня exports
 * (~/.remplanner-mcp/exports, рядом с plans/renders; та же политика B3/B4,
 * src/paths-root.ts); по умолчанию <object_id>-<дата>.<ext> в корне exports.
 * Расширение должно совпадать с форматом; .., ~/…, symlink — отказ.
 *
 * Ревью 436 №3: и умолчательное имя, и явный путь проходят через
 * resolveRootedPath — проверка границы (symlink корня, .., realpath) до любых
 * mkdir/chmod; realpath корня учитывает symlink каталога состояния (216 №11).
 */
export function resolveExportPath(input: string | undefined, ext: "pdf" | "png", objectId: string): { absolute: string; relative: string; realRoot: string } {
  if (input === undefined || input.trim() === "") {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    // имя по умолчанию — через ту же проверку границы, что и явный путь
    return resolveRootedPath(`${sanitize(objectId)}-${stamp}.${ext}`, EXPORTS_DIR, { ext: `.${ext}`, label: "exports" });
  }
  // resolveRootedPath сам проверяет symlink/.. (как plans)
  return resolveRootedPath(input, EXPORTS_DIR, { ext: `.${ext}`, label: "exports" });
}

// ---------- ревью 436 №1: профильные сущности рабочей модели ----------

/** Предметы воды старого фонда (бандл: класс Pipe, waterspots; отображаются на
 *  листе water по специальным правилам независимо от props.plan). */
const WATER_OLD_FUND_ITEMS: readonly string[] = [
  "water",
  "ceiling_water",
  "water_column_cold",
  "water_column_hot",
  "drainage_column",
];

/**
 * Ревью 436 №1: листы, которые редакторская эвристика (getPlans_Current)
 * НЕ помечает, хотя профильное оборудование на них рисуется (правила
 * отображения предметов в бандле, isAvailable/getDisplayStyle):
 * - недемонтированный radiator_old рисуется на radiators (и a/c/projections),
 *   но ITEMS-правило getPlans_Current смотрит только props.plan/plan_parent —
 *   у предметов старого фонда там только «a»;
 * - water/water_column_cold/hot, ceiling_water, drainage_column рисуются на water.
 * Явный выбор sheets не дополняется (пользователь перечислил листы сам).
 */
export function extraSheetsForOldFund(model: Record<string, unknown> | undefined | null): string[] {
  if (!model || typeof model !== "object") return [];
  // Форма модели сайта: items[id] — САМ props (id, name, pc, plan, demount, …);
  // на всякий случай поддерживаем и вложенную форму {props:{…}}.
  const items = model["items"] as
    | Record<string, { name?: string; demount?: number; props?: { name?: string; demount?: number } }>
    | undefined;
  if (!items || typeof items !== "object") return [];
  const out = new Set<string>();
  for (const item of Object.values(items)) {
    const name = item?.name ?? item?.props?.name;
    if (!name) continue;
    const demount = item?.demount ?? item?.props?.demount;
    if (name === "radiator_old") {
      // демонтированный радиатор рисуется только на листе демонтажа (b) —
      // его штатная эвристика уже включает по props.demount
      if (demount !== 1) out.add("radiators");
    } else if (WATER_OLD_FUND_ITEMS.includes(name)) {
      out.add("water");
    }
  }
  return [...out];
}

/** Развёртки есть, если хоть у одной комнаты заполнена раскладка edges_prs
 *  (ROOMS2[id].edges_prs — ревью 436 №5 «наличие данных при умолчании»). */
function hasProjectionsData(model: Record<string, unknown> | undefined | null): boolean {
  if (!model || typeof model !== "object") return false;
  const rooms2 = model["rooms2"] as Record<string, { edges_prs?: unknown[] }> | undefined;
  if (!rooms2 || typeof rooms2 !== "object") return false;
  return Object.values(rooms2).some((r) => Array.isArray(r?.edges_prs) && r.edges_prs.length > 0);
}

// ---------- ревью 436 №7: эксклюзивный доступ к странице ----------

/**
 * Мьютекс на страницу (ревью 436 №7): обёртка server/toolkit.ts не сериализует
 * вызовы, два одновременных экспорта на одной странице делили бы один download.
 * Операция получает эксклюзивный доступ: следующая ждёт завершения (включая
 * таймаут и восстановление настроек). Эпоха растёт при каждом СТАРТЕ операции —
 * предикат waitForEvent привязывает download к своей операции: позднее событие
 * после таймаута не попадает в повторный вызов (изоляция незавершённой
 * операции до повторного использования страницы).
 */
const pageOps = new WeakMap<object, { last: Promise<void>; epoch: number }>();

async function exclusivePage<T>(page: Page, op: (epoch: number) => Promise<T>): Promise<T> {
  const st = pageOps.get(page) ?? { last: Promise.resolve(), epoch: 0 };
  pageOps.set(page, st);
  const prev = st.last;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  st.last = gate;
  await prev.catch(() => {});
  const epoch = ++st.epoch;
  try {
    return await op(epoch);
  } finally {
    release();
  }
}

// ---------- ревью 443 №1/№2: блокировка уровня обработчика и «загрязнённые» страницы ----------

/**
 * Ревью 443 №2: блокировка уровня MCP-обработчика (ключ — workspace): охватывает
 * ВСЮ операцию экспорта — подготовку (normalize/restore/draw в prepareEditor),
 * оба снимка (pageEditDigest), запуск $Printer, ожидание download и восстановление
 * настроек. Мьютекс страницы (exclusivePage) начинается позже — подготовка второго
 * экспорта не должна менять страницу, пока первый ждёт download.
 */
const exportLocks = new WeakMap<object, Promise<unknown>>();

export async function withExportLock<T>(key: object, op: () => Promise<T>): Promise<T> {
  const prev = exportLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  exportLocks.set(key, prev.catch(() => {}).then(() => gate));
  await prev.catch(() => {});
  try {
    return await op();
  } finally {
    release();
  }
}

/**
 * Ревью 443 №1: страницы с неопределённым завершением экспорта (таймаут download,
 * сбой после запуска рендера, неудачное восстановление настроек). Следующий экспорт
 * такую страницу не переиспользует: Workspace.prepareExportEditor штатно закрывает
 * редактор и открывает заново — на НОВОЙ странице late-download старого заказа
 * не имеет подписчиков и не может завершить новый заказ (бандл: обработчик успеха
 * GET вызывает saveAs и off при таймауте GET до 12e5 мс).
 */
const dirtyPages = new WeakSet<object>();

export function markPageDirty(page: Page): void {
  dirtyPages.add(page);
}

export function isPageDirty(page: Page): boolean {
  return dirtyPages.has(page);
}

// ---------- ревью 436 №4: снимок/восстановление настроек $Printer ----------

/** Поля $Printer, которые трогают обработчик PDF и $Printer.png() (класс
 *  Printer, бандл 769; сохранённые настройки пользователя живут на странице
 *  между вызовами — save_print_settings). */
const PRINTER_STATE_FIELDS = [
  "orientation", "address", "author", "cover", "coverTitle", "coverTitleFontSize", "year", "titles",
  "hideLegends", "allPlans", "checkedPages", "projections", "splitCables", "printEmptyPage",
  "commonScale", "scaleByTerritories", "scaleByComments", "scaleByRulers", "scaleByOuterItems",
  "scaleByFigures", "scaleByPictures", "fontScale", "fontSize", "dx", "dy", "drawingParams",
] as const;

type PrinterSetup = { hasPrinter: boolean; hasProject: boolean; isEmpty: boolean };

/** Предполёт: $Printer есть и проект открыт (модель страницы отвечает). Гард
 *  пустого проекта — отдельно, только для PDF (ревью 436 minor 11: у
 *  $Printer.png() такого гарда в бандле нет, PNG листа с предметом без стен
 *  и колонн — корректный экспорт). */
async function printerPreflight(page: Page, kind: "pdf" | "png"): Promise<void> {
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
  if (kind === "pdf" && state.isEmpty) {
    throw new McpError("INVALID_ARGUMENT", "проект пуст (нет стен и колонн) — редактор не строит PDF ($Printer.on() показывает warning без download)", {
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

/** $Printer.off() — вернуть редактор из режима печати (бандл: off() вызывает
 *  $Project.setPlanName(cache.plan), снимает printMode, рисует заново).
 *  Только для PDF: png() сам возвращает viewbox/слои и off() не вызывает,
 *  cache.plan после png() не установлен. */
async function printerOff(page: Page): Promise<void> {
  await page.evaluate(() => {
    const P = (window as unknown as { $Printer?: { off?: () => void } }).$Printer;
    try { P?.off?.(); } catch { /* уже выключен */ }
  }).catch(() => {});
}

/**
 * Снимок настроек $Printer (до операции) — JSON-сериализуемые поля.
 * Ревью 443 follow-up: неудачный снимок — отказ ДО любых изменений страницы
 * (раньше неудача молча давала null и экспорт шёл без возможности вернуть
 * настройки). После preflight $Printer существует, поэтому null/undefined —
 * тоже сбой чтения состояния.
 */
async function snapshotPrinter(page: Page): Promise<Record<string, unknown>> {
  const snap = await page.evaluate((fields: string[]) => {
    const P = (window as unknown as { $Printer?: Record<string, unknown> }).$Printer;
    if (!P) return null;
    const snap: Record<string, unknown> = {};
    for (const f of fields) {
      const v = P[f];
      try { snap[f] = v === undefined ? undefined : JSON.parse(JSON.stringify(v)); } catch { snap[f] = undefined; }
    }
    return snap;
  }, [...PRINTER_STATE_FIELDS]).catch((e) => {
    throw new McpError("SITE_ERROR", `не удалось снять настройки $Printer до экспорта — страница не изменялась, повторите: ${String((e as Error).message).slice(0, 200)}`);
  });
  if (snap === null || typeof snap !== "object") {
    throw new McpError("SITE_ERROR", "не удалось снять настройки $Printer до экспорта ($Printer не читается) — страница не изменялась");
  }
  return snap;
}

/**
 * Восстановление настроек $Printer после операции (ревью 436 №4: png() ставит
 * hideLegends=1 и масштабирование, PDF — ориентацию/обложку; без
 * восстановления настройки протекают в следующий заказ).
 * Ревью 443 follow-up: неудача восстановления больше не глотается — вызывающая
 * сторона помечает страницу «загрязнённой» (false = не переиспользовать).
 */
async function restorePrinter(page: Page, snap: Record<string, unknown>): Promise<boolean> {
  try {
    await page.evaluate((arg: { fields: string[]; snap: Record<string, unknown> }) => {
      const P = (window as unknown as { $Printer?: Record<string, unknown> }).$Printer;
      if (!P) return;
      for (const f of arg.fields) {
        try { P[f] = arg.snap[f]; } catch { /* поле только для чтения — не критично */ }
      }
    }, { fields: [...PRINTER_STATE_FIELDS], snap });
    return true;
  } catch {
    return false;
  }
}

/** Активный лист страницы (глобальная переменная plan бандла — в «новых»
 *  именах: a, water, plaster, …). */
async function activePlan(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const p = (window as unknown as { plan?: unknown }).plan;
    return p === undefined ? null : String(p);
  }).catch(() => null);
}

/**
 * №7: изоляция незавершённой операции после таймаута. off() сбрасывает поля,
 * но не отменяет запланированные таймеры/XHR/callback с saveAs бандла; опоздавший
 * download потребляется в окне isolateMs и отменяется — в следующий вызов
 * (подписанный позже) он попасть не может. Событие позже окна остаётся
 * непотреблённым (ограничение корреляции download у Playwright — в отчёте 437).
 */
async function isolateLateDownload(page: Page, ms: number): Promise<void> {
  if (ms <= 0) return;
  const late = await page.waitForEvent("download", { timeout: ms }).catch(() => null);
  if (late !== null) await late.cancel().catch(() => {});
}

/**
 * M1 (448): состояние навигации листа — сериализуется в страницу БЕЗ модульной
 * области видимости (соответствие имён объявлено внутри тела, как в
 * switchSheetInPage). Возвращает одновременно всё, что требуется ждать после
 * штатного клика по пункту меню:
 *   plan   — window.plan бандла (setPlanName переводит в «новое» имя);
 *   active — у пункта навигации с data-plan=<старое имя> есть класс active
 *            (change_group переносит active только при ПРИНЯТОМ переходе);
 *   busy   — у #planner_container есть класс plan_change: change_group при
 *            занятом редакторе возвращает false ДО выбора пункта (клик
 *            отклонён), а при принятом класс снимается отложенно (draw через
 *            50 мс, защитный таймер 5 с) — снятие и есть «завершение перехода».
 */
export function sheetNavStateInPage(sheet: string): { plan: string | null; active: boolean; busy: boolean } {
  const oldNames: Record<string, string> = {
    a: "init", b: "break_walls", c: "create_walls", water: "waterplan",
    plaster: "shtukaturka", floor_cap: "styazhka",
  };
  const old = oldNames[sheet] ?? sheet;
  const w = window as unknown as { plan?: unknown };
  const plan = w.plan === undefined ? null : String(w.plan);
  // #planner_container — утиной типизацией (бандл проверяет hasClass; в песочнице
  // тестов HTMLElement может отсутствовать)
  const container = document.querySelector("#planner_container") as { classList?: { contains?: (t: string) => boolean } } | null;
  const busy = typeof container?.classList?.contains === "function" && container.classList.contains("plan_change") === true;
  let active = false;
  for (const el of document.querySelectorAll(".groups_navi_item")) {
    const dp = (el as HTMLElement).dataset ? (el as HTMLElement).dataset["plan"] : undefined;
    if ((dp === old || el.classList.contains(`plan_${old}`)) && el.classList.contains("active")) {
      active = true;
      break;
    }
  }
  return { plan, active, busy };
}

/**
 * M1 (448): переключение листа для PNG штатным кликом с ожиданием свободной
 * навигации и одновременного подтверждения перехода (plan + активный пункт +
 * снятие plan_change). change_group бандла отклоняет клик молча, когда у
 * #planner_container есть класс plan_change (редактор занят: отложенный draw
 * предыдущего перехода, автоматическое восстановление листа из cookie и т.п.),
 * поэтому одиночный клик терял запрос на переключение. Отклонённый/перебитый
 * клик повторяется после снятия гарда в пределах общего срока
 * (PNG_SHEET_TIMEOUT_MS — больше защитного таймера 5 с change_group).
 */
async function switchSheetForPng(page: Page, sheet: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const state = async () =>
    (await page.evaluate(sheetNavStateInPage, sheet).catch(() => null)) as
      | { plan: string | null; active: boolean; busy: boolean }
      | null;
  for (;;) {
    // свободная навигация: change_group отклонит клик при plan_change
    for (;;) {
      const st = await state();
      if (st === null) {
        if (Date.now() >= deadline) {
          throw new McpError("SITE_ERROR", `страница редактора не отвечает при переключении на лист «${sheet}»`, {
            hint: "повторите; при повторении сверьте, что редактор открыт и не показывает модальное окно",
          });
        }
        await delay(150);
        continue;
      }
      if (!st.busy || Date.now() >= deadline) break;
      await delay(150);
    }
    // штатный клик (единственное подтверждение перехода — ревью 443 №4)
    const done = await page.evaluate(switchSheetInPage, { sheet, clickOnly: true }).catch(() => null);
    if (done !== "click") {
      throw new McpError("INVALID_ARGUMENT", `пункт меню листа «${sheet}» не найден в навигации редактора — PNG переключает лист только штатным кликом`, {
        hint: "проверьте ключ листа (details.valid_sheets); переход через $Project.setPlanName не используется — он включает не все слои листа",
      });
    }
    // ждать ОДНОВРЕМЕННО нужного window.plan, активного пункта и завершения
    // перехода (гард plan_change снят); расхождение после снятия гарда —
    // клик отклонён или перебит конкурирующим переходом — повтор
    let settled = false;
    while (Date.now() < deadline) {
      const st = await state();
      if (st === null) {
        await delay(150);
        continue;
      }
      if (st.plan === sheet && st.active && !st.busy) {
        settled = true;
        break;
      }
      if (!st.busy && (st.plan !== sheet || !st.active)) break; // повтор клика
      await delay(150);
    }
    if (settled) return;
    if (Date.now() >= deadline) {
      const st = await state();
      throw new McpError("SITE_ERROR", `редактор не переключился на лист «${sheet}» за ${Math.round(timeoutMs / 1000)} с (активный: ${st?.plan ?? "неизвестен"}, навигация ${st?.busy ? "занята" : "свободна"})`, {
        hint: "повторите; при повторении сверьте бандл (change_group, getOldPlanName) и навигацию страницы",
      });
    }
  }
}

// ---------- ревью 436 minor 8: снимок редактируемых данных страницы ----------

/**
 * Ревью 436 minor 8: канонический снимок РЕДАКТИРУЕМЫХ данных страницы вокруг
 * печати. Покрывает то, что может изменить модель с точки зрения контракта MCP:
 * геометрия/план/демонтаж стен, имя/план/демонтаж/геометрия предметов и счётчики
 * всех коллекций редактора. Поля, которые штатный flow печати дозаполняет сам
 * (defaults предметов при отрисовке, кэши, ссылки id_room/id_wall), в снимок не
 * входят — их изменение не является мутацией модели (ревизию рабочей копии
 * контролирует modelHash в обработчике). Вызывается обработчиком до запуска
 * экспорта и после получения download; расхождение — страница менялась во время
 * операции, файл не публикуется.
 */
export function pageEditDigestInPage(): string {
  const w = window as unknown as Record<string, unknown>;
  const j = (x: unknown): string => { try { return JSON.stringify(x) ?? ""; } catch { return "?"; } };
  const mapLike = (v: unknown): Record<string, Record<string, unknown>> =>
    v && typeof v === "object" ? (v as Record<string, Record<string, unknown>>) : {};
  const countLike = (v: unknown): number => {
    if (!v || typeof v !== "object") return -1;
    const o = v as { length?: unknown };
    return typeof o.length === "function" ? (o.length as () => number)() : Object.keys(v as object).length;
  };
  const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 100) / 100 : -9999);
  // стены: координаты/глубина/план/демонтаж/участки (без ссылок link — циклические)
  const walls = Object.values(mapLike(w["WALLS"])).map((x) => {
    const p1 = x["p1"] as { x?: number; y?: number } | undefined;
    const p2 = x["p2"] as { x?: number; y?: number } | undefined;
    return [x["id"], num(p1?.x), num(p1?.y), num(p2?.x), num(p2?.y), num(x["depth"]), x["plan"], x["demount"] ?? 0, Object.keys((x["sectors"] ?? {}) as object).length].join(",");
  }).sort().join("|");
  // предметы: редактируемые поля props (имя/план/демонтаж/геометрия/угол)
  const items = Object.values(mapLike(w["ITEMS"])).map((x) => {
    const p = (x["props"] ?? {}) as Record<string, unknown>;
    const pc = p["pc"] as { x?: number; y?: number } | undefined;
    return [x["id"], p["name"], j(p["plan"] ?? {}), p["demount"] ?? 0, num(p["angle"]), num(p["width"]), num(p["height"]), num(pc?.x), num(pc?.y)].join(",");
  }).sort().join("|");
  const counts: string[] = [];
  for (const k of ["PILLARS", "RIGELS", "ROOMS2", "COMMENTS", "FREE_LINES", "THICK_LINES", "FREE_FIGURES", "PICTURES", "RULERS", "PIPES", "PIPES_HEAT", "PIPES_GAS", "CABLES", "CABLES_SOCKET", "SHIELDS", "PIPES_VENTILATION", "PIPES_CONDITIONER", "CABLES_CONDITIONER", "WARM_FLOORS", "CABLES_WARM_FLOOR", "PIPES_WARM_FLOOR", "ZONE_DELIMITERS", "LEVEL_HOLES"]) {
    counts.push(`${k}=${countLike(w[k])}`);
  }
  return JSON.stringify({ walls, items, counts: counts.join(",") });
}

/** Диагностика расхождения снимков: первый фрагмент различия (для details). */
export function digestDiffExcerpt(before: string, after: string): { at: number; before: string; after: string } {
  let i = 0;
  const n = Math.min(before.length, after.length);
  while (i < n && before[i] === after[i]) i++;
  return {
    at: i,
    before: before.slice(Math.max(0, i - 120), i + 180),
    after: after.slice(Math.max(0, i - 120), i + 180),
  };
}

// ---------- экспорт PDF ----------

/**
 * Экспорт PDF-альбома через $Printer (page.evaluate; механика 430d).
 * Файл НЕ пишется — возвращается ExportPrepared; публикация на диске —
 * publishExport после проверок модели/страницы (ревью 436 minor 8).
 * opts.model — рабочая модель MCP для дополнения умолчания листов (№1).
 */
export async function exportEditorPdf(
  page: Page,
  args: ExportPdfArgs,
  objectId: string,
  opts: { model?: Record<string, unknown> } = {},
): Promise<ExportPrepared> {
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
  const timeoutMs = args.timeoutMs ?? PDF_DOWNLOAD_TIMEOUT_MS;

  // 2→5. Эксклюзивный доступ к странице на всю операцию (№7).
  return exclusivePage(page, async (epoch) => {
    // preflight: PDF держит гард пустого проекта (minor 11)
    await printerPreflight(page, "pdf");

    // №4: снимок настроек до любых изменений; сбой снимка — отказ ДО изменения
    // страницы (ревью 443 follow-up)
    const snap = await snapshotPrinter(page);
    // подписка на download ДО on() (событие не теряется); предикат эпохи
    // изолирует поздние события после таймаута (№7)
    const dlPromise: Promise<Download | null> = page.waitForEvent("download", {
      timeout: timeoutMs,
      predicate: () => pageOps.get(page)?.epoch === epoch,
    }).catch(() => null);
    // ревью 443 №1: любая неудача после preflight (включая таймаут download и
    // сбой восстановления настроек) — страница «загрязнена»: следующий экспорт
    // закроет редактор и откроет заново (Workspace.prepareExportEditor)
    let failed = true;
    try {
      // №1/№4/№5: один evaluate — явные умолчания, выбор листов, флаг
      // развёрток, затем единственный on() (он запускает цикл рендера)
      const setup = await page.evaluate((a: {
        requested: string[] | null;
        extra: string[];
        projections: number;
        orientation: "p" | "l";
        title: string | null;
        author: string | null;
        legends: boolean | null;
      }) => {
        const P = (window as unknown as {
          $Printer: Record<string, unknown> & {
            plans: { n: number; sys: string; print: boolean; is_custom_plan?: boolean; shields?: Record<string, unknown> }[];
            on: () => void;
            getPlans_Current?: () => void;
            getPlans_Checked?: () => void;
          };
        }).$Printer;
        // №4: явные умолчания (конструктор Printer) — настройки предыдущего
        // заказа и сохранённые настройки пользователя не протекают
        const defaults: Record<string, unknown> = {
          orientation: "p", address: "", author: "", cover: "", coverTitle: "", coverTitleFontSize: 72,
          titles: {}, hideLegends: 0, projections: 0, splitCables: false, printEmptyPage: 0,
          commonScale: 0, scaleByTerritories: 0, scaleByComments: 0, scaleByRulers: 0,
          scaleByOuterItems: 0, scaleByFigures: 0, scaleByPictures: 0, fontScale: "auto",
          fontSize: "auto", dx: 0, dy: 0,
        };
        for (const k of Object.keys(defaults)) P[k] = defaults[k];
        P.orientation = a.orientation;
        P.author = a.author ?? "";
        if (a.title !== null || a.author !== null) {
          // обложка рисуется только при this.cover (addDocCover); пустой титул
          // подставляется бандлом (l10n «Альбом чертежей»)
          P.cover = "pdf_cover_1.svg";
          P.coverTitle = a.title ?? "";
        }
        if (a.legends !== null) P.hideLegends = a.legends ? 0 : 1;
        P.projections = a.projections;
        let shieldPlan: { sys: string; print: boolean; shields?: Record<string, unknown> } | undefined;
        let shieldSel: Record<string, unknown> | null = null;
        if (a.requested === null) {
          // №1: эвристика редактора по текущей модели страницы (вызов метода
          // напрямую — без on(), чтобы не запускать рендер)
          // M2 (448): как on() — сбросить не только print, но и карту отбора
          // экземпляров щитов: штатный getPlans_Current ДОБАВЛЯЕТ ключи в
          // существующую shields (бандл 769), и без очистки карта предыдущего
          // заказа на переиспользованной странице протекает в новый альбом
          // (пустой щит прошлого экспорта оставался выбранным).
          P.plans.forEach((p) => {
            p.print = false;
            if (p.sys === "shield") p.shields = {};
          });
          if (typeof P.getPlans_Current === "function") P.getPlans_Current();
          const editorPicked = P.plans.filter((p) => p.print).map((p) => p.sys);
          // ревью 443 №3: штатный отбор КОНКРЕТНЫХ щитов — getPlans_Current
          // выставляет shields[id]=1 только для НАПОЛНЕННЫХ щитов (бандл 769:
          // цикл SHIELDS в конце getPlans_Current). on() сбрасывает
          // plan.shields={}, а getPlans_Checked восстанавливает только print —
          // при пустой карте в plansFinal включаются ВСЕ щиты (лишняя пустая
          // страница). Сохраняем отбор до on() и возвращаем его ВНУТРИ on()
          // (обёртка getPlans_Checked ниже).
          shieldPlan = P.plans.find((p) => p.sys === "shield") as
            | { sys: string; print: boolean; shields?: Record<string, unknown> }
            | undefined;
          shieldSel = shieldPlan?.shields !== undefined
            && shieldPlan.shields !== null
            && Object.keys(shieldPlan.shields).length > 0
            ? { ...shieldPlan.shields }
            : null;
          const union = [...new Set([...editorPicked, ...a.extra])];
          const numbers: number[] = [];
          for (const key of union) {
            const plan = P.plans.find((p) => p.sys === key);
            if (plan && !numbers.includes(plan.n)) numbers.push(plan.n);
          }
          // №1: итоговые номера передаются явно (allPlans=0)
          P.allPlans = 0;
          P.checkedPages = numbers;
        } else {
          const numbers: number[] = [];
          for (const key of a.requested) {
            const plan = P.plans.find((p) => p.sys === key);
            if (plan) numbers.push(plan.n);
          }
          P.allPlans = 0;
          P.checkedPages = numbers;
        }
        if (shieldSel !== null && shieldPlan !== undefined && typeof P.getPlans_Checked === "function") {
          // ревью 443 №3: временная обёртка getPlans_Checked возвращает
          // штатный отбор щитов ВНУТРИ on() — после восстановления print и
          // ДО построения plansFinal (расширение листа щита по экземплярам).
          const nativeChecked = P.getPlans_Checked;
          P.getPlans_Checked = function () {
            nativeChecked.call(P);
            shieldPlan!.shields = shieldSel!;
          };
          try { P.on(); } finally { P.getPlans_Checked = nativeChecked; }
        } else {
          P.on();
        }
        const selected = (P.plansFinal as { sys: string; print: boolean }[] | undefined ?? [])
          .filter((p) => p.print)
          .map((p) => p.sys);
        return { checkedPages: P.checkedPages, selected, projections: P.projections };
      }, {
        requested,
        extra: requested === null ? extraSheetsForOldFund(opts.model) : [],
        projections: requested === null
          ? (hasProjectionsData(opts.model) ? 1 : 0) // №5: наличие данных при умолчании
          : (requested.includes("projections") ? 1 : 0), // №5: явный выбор
        orientation: args.orientation ?? "p",
        title: title ?? null,
        author: author ?? null,
        legends: args.legends ?? null,
      });
      // дедупликация на стороне хоста (plansFinal может содержать копии листа
      // щита с одним sys — по экземпляру на щит, ревью 443 №3); массив из
      // vm-контекста разворачивается в массив хоста
      const selectedSheets = [...new Set(setup.selected as string[])];

      const download = await dlPromise;
      if (download === null) {
        const net = await pdfNetStats(page);
        await isolateLateDownload(page, args.isolateMs ?? 15_000);
        throw new McpError("TIMEOUT", `редактор не отдал PDF за ${Math.round(timeoutMs / 1000)} с (download не получен)`, {
          hint: "повторите; при повторении проверьте, что проект открыт (project_open) и страница редактора активна; " +
            "прогон 430c показал: 0 запросов pdf_file_api = выбор листов не сработал; следующему экспорту редактор " +
            "будет открыт заново — поздний файл старого заказа не попадёт в новый",
          details: { checked_pages: [...new Set(setup.checkedPages as number[])], sheets: selectedSheets, net, timeout_ms: timeoutMs },
        });
      }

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
      failed = false;
      return {
        dest,
        buffer: buf,
        pages: pdfPageCount(buf),
        sheets: selectedSheets.length > 0 ? selectedSheets : (requested ?? []),
        suggested_filename: download.suggestedFilename(),
      };
    } finally {
      // №4/№7: возврат редактора из режима печати и восстановление настроек —
      // при любом исходе (успех, отказ, таймаут). Ревью 443 №1/follow-up:
      // неудача восстановления помечает страницу «загрязнённой» — настройки
      // могли остаться изменёнными, страница не переиспользуется.
      await printerOff(page);
      const restored = await restorePrinter(page, snap);
      if (failed || !restored) markPageDirty(page);
    }
  });
}

// ---------- экспорт PNG ----------

/**
 * Экспорт PNG листа через $Printer.png() (клиентский, на сервер не пишет).
 * Файл НЕ пишется — publishExport после проверок (minor 8).
 */
export async function exportEditorPng(page: Page, args: ExportPngArgs, objectId: string): Promise<ExportPrepared> {
  // лист валидируется ДО блокировки страницы (аргументная ошибка не должна
  // помечать страницу «загрязнённой»)
  if (args.sheet !== undefined && !PRINTER_SHEET_KEYS.includes(args.sheet)) {
    throw new McpError("INVALID_ARGUMENT", `неизвестный лист: ${args.sheet}`, {
      hint: "ключи — из $Printer.plans бандла; полный список в details.valid_sheets",
      details: { valid_sheets: PRINTER_SHEET_KEYS },
    });
  }
  const dest = resolveExportPath(args.out_path, "png", objectId);
  const timeoutMs = args.timeoutMs ?? PNG_TIMEOUT_MS;

  return exclusivePage(page, async (epoch) => {
    // preflight БЕЗ гарда пустого проекта (minor 11: png() его не имеет)
    await printerPreflight(page, "png");

    // №4: сбой снимка — отказ до изменения страницы (ревью 443 follow-up)
    const snap = await snapshotPrinter(page);
    // подписка до запуска png(); предикат эпохи (№7)
    const dlPromise: Promise<Download | null> = page.waitForEvent("download", {
      timeout: timeoutMs,
      predicate: () => pageOps.get(page)?.epoch === epoch,
    }).catch(() => null);
    // ревью 443 №1: неудача операции — страница «загрязнена»
    let failed = true;
    try {
      // лист: переключение до png() — редактор рисует текущий план.
      // №6: навигация страницы использует СТАРЫЕ имена листов. Ревью 443 №4:
      // для PNG подтверждением служит ТОЛЬКО штатный клик по пункту меню —
      // запасной setPlanName подтверждает собственное присваивание (plan/plans/
      // plan_group) и допускает печать со старыми слоями, поэтому здесь он
      // запрещён (clickOnly); общий адаптер рендера сохраняет прежнее поведение.
      // M1 (448): клик с ожиданием свободной навигации и одновременного
      // подтверждения (plan + активный пункт + снятие plan_change); при
      // отклонении клик повторяется в switchSheetForPng.
      let sheetKey: string | null = null;
      if (args.sheet !== undefined) {
        await switchSheetForPng(page, args.sheet, args.sheetTimeoutMs ?? PNG_SHEET_TIMEOUT_MS);
        sheetKey = args.sheet;
      } else {
        // minor 10: без sheet отвечаем фактическим активным листом
        sheetKey = await activePlan(page);
      }

      try {
        await page.evaluate(() => {
          const P = (window as unknown as { $Printer?: { png?: () => void } }).$Printer;
          P?.png?.();
        });
      } catch (e) {
        throw new McpError("SITE_ERROR", `запуск экспорта PNG не удался: ${String((e as Error).message).slice(0, 200)}`);
      }
      const download = await dlPromise;
      if (download === null) {
        await isolateLateDownload(page, args.isolateMs ?? 15_000);
        throw new McpError("TIMEOUT", `редактор не отдал PNG за ${Math.round(timeoutMs / 1000)} с (download не получен)`, {
          hint: "повторите; проверьте, что страница редактора активна и не показывает модальное окно; " +
            "следующему экспорту редактор будет открыт заново — поздний файл старого заказа не попадёт в новый",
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
      // minor 10: усечённый PNG — отказ (сигнатура + IHDR + размеры + IEND)
      const info = pngInfo(buf);
      if (!info.magic || info.width === null || info.width <= 0 || info.height === null || info.height <= 0 || !info.complete) {
        throw new McpError("SITE_ERROR", "полученный файл не похож на целый PNG (сигнатура/IHDR/размеры/IEND)", {
          details: { bytes: buf.length, suggested_filename: download.suggestedFilename() },
        });
      }
      failed = false;
      return {
        dest,
        buffer: buf,
        pages: null,
        sheets: sheetKey !== null ? [sheetKey] : [],
        png: { width: info.width, height: info.height },
        suggested_filename: download.suggestedFilename(),
      };
    } finally {
      // №4: png() сам возвращает viewbox/слои, но hideLegends/scaleBy*/fontScale
      // остаётся изменённым — восстанавливаем настройки (off() не зовём:
      // cache.plan не установлен, setPlanName(undefined) сломал бы лист).
      // Ревью 443 №1/follow-up: неудача восстановления — страница «загрязнена».
      const restored = await restorePrinter(page, snap);
      if (failed || !restored) markPageDirty(page);
    }
  });
}

// ---------- единая публикация результата (minor 8) ----------

/**
 * Единая точка записи файла экспорта (ревью 436 minor 8 и «Что упростить»):
 * повторная проверка корня ДО первого изменения файловой системы (№3 — никаких
 * mkdir/chmod до проверки границы), затем mkdir подкаталога (0700), повторная
 * проверка и атомарная запись (0600, B3/B4). Вызывается обработчиком ПОСЛЕ
 * проверок модели (sig рабочей копии) и страницы (pageEditDigest).
 */
export function publishExport(prepared: ExportPrepared): ExportFileResult {
  const dest = prepared.dest;
  try {
    // ревью 214 №3 (TOCTOU): повторная проверка корня до mkdir/chmod и записи;
    // ревью 436 №3: проверка идёт ПЕРЕД созданием каталога назначения
    assertRootedDirStillInside(dest, "exports");
    ensurePrivateDir(dirname(dest.absolute));
    assertRootedDirStillInside(dest, "exports");
    writePrivateFile(dest.absolute, prepared.buffer);
  } catch (e) {
    if (e instanceof McpError) throw e;
    throw planFileError(e, dest.relative, "export");
  }
  return {
    path: dest.absolute,
    relative: dest.relative,
    bytes: prepared.buffer.length,
    pages: prepared.pages,
    sheets: prepared.sheets,
    ...(prepared.png !== undefined ? { png: prepared.png } : {}),
    suggested_filename: prepared.suggested_filename,
  };
}
