// Фейковая страница редактора для юнит-тестов экспорта (437/445): vm-контекст
// с window, эмуляция $Printer по бандлу 429/769 (on()/getPlans_Current()/
// getPlans_Checked()/png()/off(), расширение листа щита по экземплярам),
// навигация листов (клик меняет активный план), очередь download и предикат
// эпохи. Без сети и без браузера.
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import type { Page } from "playwright-core";

export type FakeDownload = { name: string; buffer: Buffer; path: () => Promise<string>; suggestedFilename: () => string };

export function fakeDownload(name: string, buffer: Buffer): FakeDownload {
  const file = join(tmpdir(), `437-dl-${name.replace(/[^a-z0-9_.-]/gi, "_")}`);
  writeFileSync(file, buffer);
  return { name, buffer, path: async () => file, suggestedFilename: () => name };
}

/** Планы $Printer.plans бандла (класс Printer, конструктор). */
export function bundlePlans(): { n: number; sys: string; print: boolean }[] {
  return [
    { n: 1, sys: "a", print: false }, { n: 2, sys: "b", print: false }, { n: 3, sys: "c", print: false },
    { n: 4, sys: "rooms", print: false }, { n: 5, sys: "radiators", print: false },
    { n: 6, sys: "furniture", print: false }, { n: 7, sys: "santeh", print: false },
    { n: 8, sys: "water", print: false }, { n: 9, sys: "sockets", print: false },
    { n: 10, sys: "light", print: false }, { n: 11, sys: "light_connections", print: false },
    { n: 12, sys: "warm_floor", print: false }, { n: 13, sys: "conditioners", print: false },
    { n: 24, sys: "shield", print: false }, { n: 23, sys: "security", print: false },
    { n: 22, sys: "ventilation", print: false }, { n: 14, sys: "cables", print: false },
    { n: 15, sys: "floor", print: false }, { n: 16, sys: "walls", print: false },
    { n: 17, sys: "ceiling", print: false }, { n: 18, sys: "hydroisolation", print: false },
    { n: 19, sys: "isolation", print: false }, { n: 20, sys: "plaster", print: false },
    { n: 21, sys: "floor_cap", print: false }, { n: 0, sys: "projections", print: false },
  ];
}

/** Старые имена навигации ($Project.getOldPlanName бандла) — для пунктов меню. */
export const OLD_NAV_NAMES: Record<string, string> = {
  a: "init", b: "break_walls", c: "create_walls", water: "waterplan",
  plaster: "shtukaturka", floor_cap: "styazhka",
};

export const pdfBuf = (pages = 1): Buffer =>
  Buffer.from("%PDF-1.4\n" + Array.from({ length: pages }, () => "1 0 obj<</Type/Page>>endobj\n").join("") + "%%EOF", "latin1");

/** Целый PNG: подпись + IHDR + IEND. */
export function pngBuf(width = 100, height = 80): Buffer {
  const head = Buffer.alloc(8 + 25);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  const tail = Buffer.alloc(12);
  tail.writeUInt32BE(0, 0);
  tail.write("IEND", 4, "latin1");
  return Buffer.concat([head, tail]);
}

export type FakePageOptions = {
  /** Стартовое состояние $Printer (сохранённые настройки пользователя). */
  printer?: Record<string, unknown>;
  /** Эвристика редактора (getPlans_Current): ключи листов, которые бандл
   *  помечает по модели СТРАНИЦЫ (в тесте — без старого фонда). */
  editorPicks?: string[];
  /** Экземпляры щитов SHIELDS (бандл 769): getPlans_Current помечает print и
   *  shields[id]=1 только для наполненных; on() расширяет лист по карте. */
  shieldsModel?: Record<string, { filled?: boolean }>;
  walls?: number;
  pillars?: number;
  /** Глобальный plan страницы (активный лист). */
  plan?: string;
  /** Стены/предметы страницы для pageEditDigest. */
  pageWalls?: Record<string, Record<string, unknown>>;
  pageItems?: Record<string, { props?: unknown }>;
  /** Убрать навигацию (отрицательный тест №4: пункта меню нет, setPlanName доступен). */
  noNav?: boolean;
  /** M1 (448): длительность гарда plan_change у #planner_container после
   *  ПРИНЯТОГО клика (бандл: снятие отложено на 50 мс — draw; защитный таймер 5 с).
   *  0 (по умолчанию) — гард после клика не ставится (старое поведение тестов). */
  planChangeMs?: number;
  /** M1 (448): редактор занят в момент старта экспорта — гард plan_change стоит
   *  указанное время с момента создания страницы (клики отклоняются). */
  busyPlanChangeMs?: number;
  /** M1 (448): отложенное восстановление листа из cookie (ветка restore бандла):
   *  через delayMs (по умолчанию 100) план кратко становится via (restore
   *  присваивает "a"), ещё через 100 мс change_group переводит на plan и ставит
   *  гард на guardMs (по умолчанию 400). Однократно, от создания страницы. */
  cookieRestore?: { plan: string; via?: string; delayMs?: number; guardMs?: number };
  /** Хук после setup-evaluate (подмена каталога во время ожидания download). */
  afterSetup?: () => void;
  /** Скачать ли download и когда; очередь (по одному на операцию), по исчерпании
   *  — дефолт по типу операции. autoDownload:false — эмит только вручную. */
  downloads?: FakeDownload[];
  autoDownload?: boolean;
  /** Задержка каждого evaluate (мс) — для теста мьютекса. */
  evaluateDelayMs?: number;
  /** Учёт параллельности evaluate. */
  counter?: { inFlight: number; maxInFlight: number };
  /** Упала ли страница после запуска on()/png() (evaluate бросает — исход
   *  операции неопределённый, ревью 443 №1). */
  failAfterOn?: boolean;
  /** Сбой снимка настроек $Printer (ревью 443 follow-up). */
  snapshotThrows?: boolean;
  /** Сбой восстановления настроек (ревью 443 follow-up). */
  restoreThrows?: boolean;
  /** Журнал шагов страницы/операций: "preflight|snapshot|setup|restore|netstats|
   *  switchSheet|digest|off|normalize" — порядок восстановления/подготовки. */
  events?: string[];
};

type PlanEntry = { n: number; sys: string; print: boolean; shields?: Record<string, unknown>; id_shield?: string };

export function makeFakePage(opts: FakePageOptions): Page & { __emit: (d: FakeDownload) => void; __printer: () => Record<string, unknown> } {
  const printer: Record<string, unknown> = {
    orientation: "p", address: "", author: "", cover: "", coverTitle: "", coverTitleFontSize: 72,
    titles: {}, hideLegends: 0, allPlans: 0, checkedPages: [], projections: 0, splitCables: false,
    printEmptyPage: 0, commonScale: 0, scaleByTerritories: 0, scaleByComments: 0, scaleByRulers: 0,
    scaleByOuterItems: 0, scaleByFigures: 0, scaleByPictures: 0, fontScale: "auto", fontSize: "auto",
    dx: 0, dy: 0, drawingParams: {},
    plans: bundlePlans() as PlanEntry[],
    plansFinal: [] as PlanEntry[],
    onCount: 0,
    ...(opts.printer ?? {}),
  };
  const plansOf = (): PlanEntry[] => printer["plans"] as PlanEntry[];
  // бандл: у листа щита есть карта выбранных экземпляров (конструктор Printer)
  (plansOf().find((p) => p.sys === "shield") as PlanEntry).shields = {};
  const w: Record<string, unknown> = {
    $Printer: printer,
    WALLS: { length: () => opts.walls ?? 3 },
    PILLARS: { length: () => opts.pillars ?? 0 },
    plan: opts.plan ?? "a",
    ...(opts.pageWalls ? { WALLS: { length: () => Object.keys(opts.pageWalls!).length, ...opts.pageWalls } } : {}),
    ...(opts.pageItems ? { ITEMS: opts.pageItems } : {}),
    ...(opts.shieldsModel ? { SHIELDS: opts.shieldsModel } : {}),
    $Project: {
      setPlanName: (n: string) => { w["plan"] = n; setPlanCalls.push(n); },
    },
  };
  const setPlanCalls: string[] = [];
  // M1 (448): гард plan_change у #planner_container (change_group бандла)
  let planChange = false;
  const setPlanChange = (on: boolean): void => { planChange = on; };
  if ((opts.busyPlanChangeMs ?? 0) > 0) {
    planChange = true;
    setTimeout(() => setPlanChange(false), opts.busyPlanChangeMs).unref?.();
  }
  // M1 (448): однократное отложенное восстановление листа из cookie. По бандлу:
  // restore синхронно присваивает via ("a" — кратко виден) и СНИМАЕТ active со
  // всех пунктов навигации (цель из cookie ≠ init — active не ставится); через
  // delayMs+100 change_group переводит на plan: гард plan_change + active на
  // целевом пункте (моделируем незагардированно — худший случай гонки).
  if (opts.cookieRestore !== undefined) {
    const cr = opts.cookieRestore;
    setTimeout(() => {
      w["plan"] = cr.via ?? "a";
      activeKey = null;
      setTimeout(() => {
        setPlanChange(true);
        w["plan"] = cr.plan;
        activeKey = cr.plan;
        setTimeout(() => setPlanChange(false), cr.guardMs ?? 400).unref?.();
      }, 100).unref?.();
    }, cr.delayMs ?? 100).unref?.();
  }
  // getPlans_Current — эвристика бандла: editorPicks + наполненные щиты
  // (бандл 769: цикл SHIELDS в конце getPlans_Current). ВАЖНО (448 M2): как
  // штатный метод, ключи ДОБАВЛЯЕТ в существующую карту shields — самосброс
  // карты убран: он скрывал утечку отбора щитов предыдущего заказа при
  // повторном экспорте на той же странице.
  (printer as { getPlans_Current?: () => void })["getPlans_Current"] = () => {
    const picks = new Set(opts.editorPicks ?? ["a"]);
    for (const p of plansOf()) p.print = picks.has(p.sys);
    const shield = plansOf().find((p) => p.sys === "shield") as PlanEntry;
    for (const [sid, sd] of Object.entries(opts.shieldsModel ?? {})) {
      if (sd.filled) {
        shield.print = true;
        shield.shields![sid] = 1;
      }
    }
  };
  (printer as { getPlans_Checked?: () => void })["getPlans_Checked"] = () => {
    const checked = printer.checkedPages as number[];
    for (const p of plansOf()) p.print = checked.includes(p.n);
  };
  (printer as { on?: () => void })["on"] = () => {
    printer["onCount"] = ((printer["onCount"] as number) ?? 0) + 1;
    const log = (printer["onLog"] as Record<string, unknown>[]) ?? [];
    log.push({
      allPlans: printer["allPlans"],
      checkedPages: [...(printer["checkedPages"] as number[])],
      projections: printer["projections"],
      cover: printer["cover"],
      coverTitle: printer["coverTitle"],
      author: printer["author"],
      hideLegends: printer["hideLegends"],
      orientation: printer["orientation"],
    });
    printer["onLog"] = log;
    const plans = plansOf();
    // бандл on(): сброс print и карты щитов, затем getPlans_Checked/Current
    for (const p of plans) {
      p.print = false;
      if (p.sys === "shield") p.shields = {};
    }
    const checked = printer.checkedPages as number[];
    const all = printer.allPlans as number;
    if (all === 1 && String(checked[0]) === "0") {
      (printer as { getPlans_Current?: () => void }).getPlans_Current?.();
    } else {
      (printer as { getPlans_Checked?: () => void }).getPlans_Checked?.();
    }
    // on(): projections flag добавляет projections (бандл 769)
    if ((printer["projections"] as number) === 1) {
      for (const p of plans) if (p.sys === "projections") p.print = true;
    }
    const plansFinal: PlanEntry[] = plans.filter((p) => p.print).map((p) => ({ ...p }));
    // бандл 769: расширение листа щита по экземплярам — plansFinal[i].shields
    // (пустая карта → ВСЕ щиты; ревью 443 №3 проверяет сохранение отбора)
    const idx = plansFinal.findIndex((p) => p.sys === "shield" && p.print);
    if (idx >= 0) {
      let inserted = 0;
      for (const [sid] of Object.entries(opts.shieldsModel ?? {})) {
        const map = plansFinal[idx]!.shields as Record<string, unknown> | undefined;
        if (!map || Object.keys(map).length === 0 || map[sid]) {
          plansFinal.splice(idx + inserted + 1, 0, { ...plansFinal[idx]!, id_shield: sid });
          inserted++;
        }
      }
      if (inserted === 0) plansFinal[idx]!.print = false;
    }
    printer["plansFinal"] = plansFinal;
  };
  (printer as { off?: () => void })["off"] = () => { printer["offCount"] = ((printer["offCount"] as number) ?? 0) + 1; };
  (printer as { png?: () => void })["png"] = () => {
    // бандл: png() ставит hideLegends=1 и масштабирование, не восстанавливает
    printer["pngCount"] = ((printer["pngCount"] as number) ?? 0) + 1;
    printer["hideLegends"] = 1;
    printer["scaleByTerritories"] = 2;
    printer["commonScale"] = 0;
    printer["fontScale"] = "none";
    // M1 (448): активный лист в момент png() (должен быть уже целевым)
    printer["pngPlan"] = w["plan"];
  };

  // навигация страницы: пункты меню со СТАРЫМИ именами (клик меняет активный
  // план — как change_group бандла). M1 (448): клик при гарде plan_change
  // ОТКЛОНЯЕТСЯ (change_group возвращает false до выбора пункта); принятый клик
  // синхронно меняет план и активный пункт, гард снимается через planChangeMs.
  let activeKey: string | null = opts.plan ?? "a";
  const navItems = Object.values(
    Object.fromEntries(
      (Object.keys(OLD_NAV_NAMES) as string[]).concat(
        ["rooms", "radiators", "furniture", "santeh", "sockets", "light", "light_connections",
          "warm_floor", "conditioners", "shield", "security", "ventilation", "cables", "floor",
          "walls", "ceiling", "hydroisolation", "isolation", "floor_cap"],
      ).map((key) => {
        const old = OLD_NAV_NAMES[key] ?? key;
        return [key, {
          dataset: { plan: old },
          classList: { contains: (t: string) => t === `plan_${old}` || (t === "active" && activeKey === key) },
          click: () => {
            if (planChange) return; // занятый редактор — клик отклонён
            activeKey = key;
            w["plan"] = key;
            if ((opts.planChangeMs ?? 0) > 0) {
              setPlanChange(true);
              setTimeout(() => setPlanChange(false), opts.planChangeMs).unref?.();
            }
          },
        }];
      }),
    ),
  );
  const plannerContainer = {
    classList: { contains: (t: string) => t === "plan_change" && planChange },
  };
  const waiters: Array<{ predicate?: (d: unknown) => boolean; resolve: (d: FakeDownload) => void; timer: NodeJS.Timeout }> = [];
  const sandbox = {
    window: w,
    document: {
      querySelectorAll: (sel: string) => (opts.noNav || sel !== ".groups_navi_item" ? [] : navItems),
      querySelector: (sel: string) => (sel === "#planner_container" ? plannerContainer : null),
    },
    performance: { getEntriesByType: () => [] },
    JSON,
    Object,
    Array,
  };
  const runInPage = <T,>(fn: (...a: unknown[]) => T, arg?: unknown): T => {
    const context = vm.createContext({ ...sandbox, __arg__: arg });
    return vm.runInContext(`(${fn.toString()})(__arg__)`, context, { timeout: 5000 }) as T;
  };
  const mark = (fnSrc: string): string => {
    if (fnSrc.includes("groups_navi_item") && fnSrc.includes("plan_change")) return "navState";
    if (fnSrc.includes("groups_navi_item")) return "switchSheet";
    if (fnSrc.includes("hasPrinter")) return "preflight";
    if (fnSrc.includes("const snap")) return "snapshot";
    if (fnSrc.includes("checkedPages") && fnSrc.includes("plansFinal")) return "setup";
    if (fnSrc.includes("arg.fields") || fnSrc.includes("arg.snap")) return "restore";
    if (fnSrc.includes("performance")) return "netstats";
    if (fnSrc.includes("ITEMS") && fnSrc.includes("WALLS")) return "digest";
    if (fnSrc.includes("off?.")) return "off";
    return "evaluate";
  };
  let onCountSeen = 0;
  let pngSeen = 0;
  const dlQueue = [...(opts.downloads ?? [])];
  const page = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      const c = opts.counter;
      if (c) { c.inFlight++; c.maxInFlight = Math.max(c.maxInFlight, c.inFlight); }
      const src = String(fn);
      opts.events?.push(mark(src));
      try {
        if (opts.snapshotThrows && mark(src) === "snapshot") throw new Error("snapshot сломан");
        if (opts.restoreThrows && mark(src) === "restore") throw new Error("restore сломан");
        if (opts.evaluateDelayMs) await new Promise((r) => setTimeout(r, opts.evaluateDelayMs));
        const result = runInPage(fn as (...a: unknown[]) => unknown, arg);
        // эмуляция бандла: после запуска on()/png() редактор отдаёт download
        const nowOn = (printer["onCount"] as number) ?? 0;
        const nowPng = (printer["pngCount"] as number) ?? 0;
        const pngRan = nowPng > pngSeen;
        if (nowOn > onCountSeen || pngRan) {
          onCountSeen = nowOn;
          pngSeen = nowPng;
          if (opts.failAfterOn) throw new Error("страница упала после запуска печати (исход операции неопределённый)");
          await opts.afterSetup?.();
          setTimeout(() => {
            if (opts.autoDownload === false) return;
            // один download за операцию: очередь или дефолт по типу операции
            const next = dlQueue.shift() ?? fakeDownload(pngRan ? "plan.png" : "export.pdf", pngRan ? pngBuf() : pdfBuf(1));
            page.__emit(next);
          }, 20);
        }
        return result;
      } finally {
        if (c) c.inFlight--;
      }
    },
    waitForEvent: (event: string, o: { timeout?: number; predicate?: (d: unknown) => boolean } = {}) =>
      new Promise<FakeDownload>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), o.timeout ?? 60000);
        // долгие таймеры ожидания (6 мин у PDF) не должны держать процесс тестов
        timer.unref?.();
        waiters.push({ predicate: o.predicate, resolve: (d) => { clearTimeout(timer); resolve(d); }, timer });
      }),
    __emit: (d: FakeDownload) => {
      // событие получают ТОЛЬКО ожидающие с истинным предикатом (эпоха)
      const idx = waiters.findIndex((w2) => !w2.predicate || w2.predicate(d) === true);
      if (idx >= 0) {
        const w2 = waiters.splice(idx, 1)[0]!;
        w2.resolve(d);
      }
    },
    __printer: () => printer,
    __setPlanCalls: setPlanCalls,
  } as unknown as Page & { __emit: (d: FakeDownload) => void; __printer: () => Record<string, unknown>; __setPlanCalls: string[] };
  return page;
}
