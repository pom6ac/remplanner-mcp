// Проверка комплектности готового PDF-альбома (этап 470, P2). Чистая функция
// над распарсенным текстом PDF (extractPdfText) и компактной моделью.
//
// Что проверяется (задание 451-hermes-gap.md, P2):
//   1) состав листов по заголовкам страниц против чек-листа применимости,
//      построенного по модели (sheetChecklist): нужен и есть → pass,
//      нужен и нет → conflict, применимость неизвестна → unknown, не нужен →
//      not_applicable;
//   2) обязательные атрибуты листов: штамп/номер листа, легенда там, где в
//      модели есть обозначения, размерные подписи на плане обмера/монтажа;
//   3) отдельным списком — разделы, которых в альбоме remplanner нет вовсе
//      (узлы, спецификации/ведомости, открытые вопросы, ревизия комплекта,
//      контрольный обмер и приёмка скрытых работ) — status unknown,
//      «дополнить вручную», без генерации;
//   4) ревизия файла (хеш, дата, число страниц) собирает вызывающая сторона
//      (readAlbumFile) — здесь только проверки по содержимому.
//
// Всё, что определено по тексту PDF, проверяется по тексту: если заголовок или
// штамп отрисованы кривыми (у листа «Исходный план» remplanner заголовок —
// кривые), текстовая проверка честно возвращает unknown, а не ложный verdict.
//
// Ревью 474:
//   №5 — ключ листа сохраняется при сопоставлении (без повторного поиска по
//        первому префиксу), точное совпадение заголовка приоритетнее
//        префиксного, префиксные страницы не приписываются листу, у которого
//        уже есть точная страница; неоднозначность → unknown;
//   №6 — уверенность хранится по странице: conflict «листа нет» только когда
//        состав ВСЕХ страниц известен (у каждой есть полный текст без ошибок
//        декодирования); иначе unknown;
//   №7 — pass по размерам только при контексте (несколько числовых подписей
//        или высотная отметка H=), одиночное число/год — unknown; легенда с
//        отрицанием («условные обозначения отсутствуют») — не pass.
// Ревью 482 (этап 483, fail-closed вместо ложного pass/conflict):
//   №5 — точный фрагмент названия без штампа «Лист N» (строка оглавления,
//        примечание) больше не назначает лист странице: страница unknown,
//        строке листа — факт «заголовок без штампа», а не pass;
//   №6 — страница, опознанная только по фрагменту «Лист N», не делает состав
//        альбома известным (ложный conflict «листа нет» у листа с графическим
//        заголовком); на распознанной странице штамп/размеры, отрисованные
//        кривыми, дают unknown, а не conflict;
//   №7 — отдельная ссылка «Лист N» вне штампа — не pass по штампу; заголовок
//        легенды без записей — не pass по легенде; два голых числа — не pass
//        по размерам.
import type { CompactModel } from "../model/compact.ts";
import { sheetChecklist } from "./checklist.ts";
import { SHEET_TITLE_ALIASES } from "./sheets.ts";
import type { PdfPageText, PdfText } from "./pdf.ts";
import type {
  AlbumCheckReport, AttributeRow, FileRevisionBase, ManualRow, PageRevision, SheetRow,
} from "./types.ts";

/** Нормализация названия листа: нижний регистр, ё→е, схлопывание пробелов. */
function norm(s: string): string {
  return s.toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ").trim();
}

const SHEET_NUMBER_RE = /^лист\s+(\d+)$/;
const COVER_RE = /^альбом(\s|$)/;
/** Легенда: «условные обозначения» / «обозначения отделки» (текст уже нормализован). */
const LEGEND_RE = /условные обозначения|обозначения отделки/;
/** Легенда с отрицанием — упоминание отсутствия легенды, не сама легенда (ревью 474 №7).
 * \b и \w в JS не работают с кириллицей — только литеральные альтернативы. */
const LEGEND_NEGATION_RE = /отсутств|не привод|не выполн|не найден/;
/** Кандидат в размерные подписи: числовой кусок, как «310» / «H=310». */
const DIM_TEXT_RE = /^(?:[hs]\s*=)?\s*\d{2,}(?:[.,]\d+)?$/i;
/** Явно размерный контекст: высотная отметка «H=270». */
const H_DIM_RE = /^[hs]\s*=\s*\d/i;

type PageMatch = {
  page: PdfPageText;
  kind: "sheet" | "cover" | "unknown";
  /** Кусок-заголовок, по которому страница отнесена к листу. */
  titlePiece: string | null;
  /** Выбранный лист (сохранённый ключ, ревью 474 №5) или null. */
  row: SheetRow | null;
  sheetNumber: number | null;
};

/** Упоминание названия листа префиксом другого куска (не заголовок) — ревью 479 №5. */
type PageMention = { page: number; piece: string };

/**
 * Сопоставить страницы с листами. Приоритет — ТОЧНОЕ совпадение куска с
 * названием листа (ревью 479 №5), причём ревизия 482 №5: лист назначается
 * странице только когда точный заголовок ПОДТВЕРЖДЁН штампом «Лист N» —
 * точный фрагмент названия в строке оглавления или примечании страницу
 * листом не делает (страница остаётся unknown, строке листа возвращается
 * отдельный факт в `unattributed`). Префиксное совпадение — только упоминание
 * (`mentions`), два разных листа с точным совпадением на одной странице —
 * неоднозначность (unknown), точная страница исключает префиксные упоминания
 * на других страницах из признания заголовком (ревью 474 №5). Ревизия 482 №6/№7:
 * страница, опознанная только по фрагменту «Лист N», тоже остаётся unknown —
 * отдельная ссылка на номер вне штампа не доказывает ни штамп, ни лист.
 */
function matchPages(pdf: PdfText, titles: Array<[string, SheetRow]>): {
  matches: PageMatch[];
  mentions: Map<SheetRow, PageMention[]>;
  unattributed: Map<SheetRow, PageMention[]>;
} {
  const exactRows = new Set<SheetRow>();
  // первый проход: точные совпадения
  const pre = pdf.pages.map((page) => {
    let sheetNumber: number | null = null;
    let isCover = false;
    for (const piece of page.pieces) {
      const n = norm(piece);
      if (n === "") continue;
      const num = n.match(SHEET_NUMBER_RE);
      if (num) {
        sheetNumber = Number(num[1]);
        continue;
      }
      if (COVER_RE.test(n)) isCover = true;
      for (const [normTitle, row] of titles) {
        if (n === normTitle) exactRows.add(row);
      }
    }
    return { page, sheetNumber, isCover };
  });
  const mentions = new Map<SheetRow, PageMention[]>();
  const unattributed = new Map<SheetRow, PageMention[]>();
  const matches = pre.map(({ page, sheetNumber, isCover }) => {    // точное совпадение на ЭТОЙ странице
    const exactHere = new Map<SheetRow, string>();
    for (const piece of page.pieces) {
      const n = norm(piece);
      if (n === "") continue;
      for (const [normTitle, row] of titles) {
        if (n === normTitle) {
          if (!exactHere.has(row) || normTitle.length > norm(exactHere.get(row)!).length) exactHere.set(row, piece);
        } else if (
          (n.startsWith(normTitle + " ") || n.startsWith(normTitle + ".") || n.startsWith(normTitle + " (")) &&
          !exactRows.has(row)
        ) {
          // префикс — только упоминание (ревью 479 №5): лист не присваивается
          const list = mentions.get(row) ?? [];
          list.push({ page: page.page, piece });
          mentions.set(row, list);
        }
      }
    }
    if (exactHere.size === 1) {
      const [row, piece] = [...exactHere.entries()][0]!;
      if (sheetNumber !== null) {
        // заголовок подтверждён штампом «Лист N» — страница отнесена листу
        return { page, kind: "sheet", titlePiece: piece, row, sheetNumber } as PageMatch;
      }
      // ревью 482 №5: точный фрагмент названия без штампа — оглавление или
      // примечание; страницу листу не присваиваем
      const list = unattributed.get(row) ?? [];
      list.push({ page: page.page, piece });
      unattributed.set(row, list);
      return { page, kind: "unknown", titlePiece: piece, row: null, sheetNumber } as PageMatch;
    }
    if (exactHere.size > 1) {
      // два разных листа точным совпадением на одной странице — неоднозначно
      return { page, kind: "unknown", titlePiece: null, row: null, sheetNumber } as PageMatch;
    }
    // ревью 482 №6/№7: страница без точного заголовка — unknown даже при
    // найденном «Лист N» (отдельная ссылка на номер — не штамп листа)
    const kind = isCover && sheetNumber === null ? "cover" : "unknown";
    return { page, kind, titlePiece: null, row: null, sheetNumber } as PageMatch;
  });
  return { matches, mentions, unattributed };
}

function pageText(page: PdfPageText): string {
  return norm(page.pieces.join("\n"));
}

/** Кандидаты в размерные подписи: любые одиночные числовые куски (включая годы). */
function numericPieces(page: PdfPageText): string[] {
  return page.pieces.map((p) => p.trim()).filter((p) => /\d{2,}/.test(p) && DIM_TEXT_RE.test(p));
}

/**
 * Явное свидетельство размерной линии (ревью 474 №7, ревизия 482 №7): только
 * высотная/именованная отметка «H=270», «S=20.80». Два и более голых числа
 * (в том числе трёхзначные номера изделий или строки оглавления) свидетельством
 * размеров не считаются — unknown, не pass.
 */
function hasDimensionContext(page: PdfPageText): boolean {
  return page.pieces.some((p) => H_DIM_RE.test(p.trim()) && /\d/.test(p));
}

/** Куски-легенды страницы: найденные и с отрицанием (ревью 474 №7). */
function legendPieces(page: PdfPageText): { found: string[]; negated: string[] } {
  const found: string[] = [];
  const negated: string[] = [];
  for (const piece of page.pieces) {
    const n = norm(piece);
    if (!LEGEND_RE.test(n)) continue;
    (LEGEND_NEGATION_RE.test(n) ? negated : found).push(piece);
  }
  return { found, negated };
}

/** Страница с полным достоверным текстом: состав альбома по ней известен. */
function pageFullyReadable(p: PdfPageText): boolean {
  return p.pieces.length > 0 && p.decode_errors === 0;
}

/**
 * Проверка альбома. `file` — ревизия файла (хеш/дата/размер собирает
 * readAlbumFile: у проверок доступа к файлу другой слой).
 */
export function checkAlbum(pdf: PdfText, cm: CompactModel, file: FileRevisionBase): AlbumCheckReport {
  const rows = sheetChecklist(cm);
  // название листа и его алиасы (штамп может отличаться от ru-метки $Printer)
  const titles: Array<[string, SheetRow]> = rows.flatMap((r) => {
    const entries = new Map<string, SheetRow>([[norm(r.title), r]]);
    const aliases = SHEET_TITLE_ALIASES[r.key.replace(/^custom:.*/, "")] ?? [];
    for (const a of aliases) entries.set(norm(a), r);
    return [...entries.entries()];
  });
  const { matches, mentions, unattributed } = matchPages(pdf, titles);
  // нормализованные названия листов (с алиасами) — для отсечения заголовков
  // листов от записей легенды (ревью 482 №7)
  const normTitles = new Set(titles.map(([normTitle]) => normTitle));

  // страницы к строкам листов: ключ уже сохранён сопоставлением (ревью 474 №5),
  // повторный поиск по первому префиксу не выполняется
  for (const m of matches) {
    if (m.row === null) continue;
    m.row.present = true;
    m.row.pages.push(m.page.page);
  }

  // лист «Исходный план»: заголовок в альбоме remplanner отрисован кривыми.
  // Страница без штампа и заголовка, но с контекстом размерных подписей, —
  // кандидат: честный unknown с фактом, не pass.
  const sheetA = rows.find((r) => r.key === "a");
  if (sheetA && sheetA.present !== true) {
    const candidate = matches.find(
      (m) => m.kind === "unknown" && m.page.pieces.length > 0 && hasDimensionContext(m.page) && m.sheetNumber === null,
    );
    if (candidate) {
      sheetA.present = null;
      sheetA.pages.push(candidate.page.page);
    }
  }

  // состав альбома известен, только если у КАЖДОЙ страницы полный текст без
  // ошибок декодирования (ревью 474 №6) И каждая страница отнесена к листу
  // (точный заголовок + штамп) или обложке (ревью 482 №6): страница, опознанная
  // только по фрагменту «Лист N» или по точному заголовку без штампа, может
  // оказаться любым листом — «листа нет» утверждать нельзя
  const incompletePages = pdf.pages.filter((p) => !pageFullyReadable(p));
  const unidentifiedPages = matches.filter((m) => m.kind === "unknown").map((m) => m.page.page);
  const compositionKnown = pdf.pages.length > 0 && incompletePages.length === 0 && unidentifiedPages.length === 0;
  const incompleteList = incompletePages.map((p) => p.page).concat(unidentifiedPages).join(", ");
  for (const row of rows) {
    if (row.present === true || row.pages.length > 0) continue;
    if (compositionKnown) row.present = false;
  }

  const modelBasis: Record<string, number> = {
    walls: cm.walls.length,
    rooms: cm.rooms.length,
    items: cm.items.length,
    pillars: cm.pillars.length,
    pipes: cm.pipes.length + cm.pipes_heat.length + cm.pipes_warm_floor.length + cm.pipes_conditioner.length + cm.pipes_ventilation.length,
    cables: cm.cables.length + cm.cables_socket.length + cm.cables_conditioner.length + cm.cables_warm_floor.length,
    shields: cm.shields.length,
    custom_plans: cm.custom_plans.length,
  };

  const CRITERION_SHEET = "лист нужен, если в модели есть сущности соответствующего вида; наличие — по заголовкам страниц PDF";
  for (const row of rows) {
    row.criterion = CRITERION_SHEET;
    if (row.applicable === "no") {
      row.status = "not_applicable";
      row.explanation = row.present === true
        ? `Лист присутствует (стр. ${row.pages.join(", ")}), а сущностей соответствующего вида в модели нет: ${row.basis}. Проверить, что лист не пустой.`
        : `Не нужен: ${row.basis}.`;
      continue;
    }
    if (row.applicable === "unknown") {
      row.status = "unknown";
      row.explanation = row.present === true
        ? `Применимость по модели не определяется (${row.basis}), но лист найден (стр. ${row.pages.join(", ")}) — комплектность не опровергнута.`
        : `Применимость по модели не определяется: ${row.basis}. Наличие листа проверить визуально.`;
      continue;
    }
    if (row.present === true) {
      row.status = "pass";
      row.explanation = `Нужен и есть: стр. ${row.pages.join(", ")}. ${row.basis}.`;
    } else if (mentions.has(row)) {
      // ревью 479 №5: упоминание названия — не заголовок листа: unknown с
      // фактом, а не pass по префиксу и не conflict «нужен и нет»
      const list = mentions.get(row)!;
      row.status = "unknown";
      row.explanation = `Нужен (${row.basis}), но точный заголовок листа в тексте PDF не найден — только упоминание «${list[0]!.piece}» (стр. ${list.map((x) => x.page).join(", ")}). Упоминание в примечании не доказывает наличие листа: сверить визуально.`;
    } else if (unattributed.has(row)) {
      // ревью 482 №5: точный фрагмент названия без штампа — строка оглавления
      // или примечание; страница листу не присвоена, pass невозможен
      const list = unattributed.get(row)!;
      row.status = "unknown";
      row.explanation = `Нужен (${row.basis}). Точный фрагмент названия «${list[0]!.piece}» найден (стр. ${list.map((x) => x.page).join(", ")}), но страница не подтверждена штампом «Лист N» — фрагмент мог оказаться строкой оглавления или примечания, а не заголовком листа. Сверить визуально.`;
    } else if (row.present === false) {
      row.status = "conflict";
      row.explanation = `Нужен и нет: заголовок листа в тексте PDF не найден, состав всех страниц файла известен. ${row.basis}.`;
    } else if (row.pages.length > 0) {
      row.status = "unknown";
      row.explanation = `Нужен (${row.basis}), но заголовок листа в тексте PDF не найден, а страница без заголовка есть (стр. ${row.pages.join(", ")}). Отнести страницу к листу визуально: в старых альбомах remplanner заголовок/штамп могли быть отрисованы кривыми.`;
    } else {
      row.status = "unknown";
      row.explanation = `Нужен (${row.basis}), но состав страниц файла известен не полностью (стр. ${incompleteList} — текст не извлечён или декодирован с ошибками). Отсутствие листа утверждать нельзя — сверить визуально.`;
    }
  }

  // ------------------------------------------------------------ атрибуты
  const attributes: AttributeRow[] = [];
  for (const m of matches) {
    const sheetTitle = m.titlePiece ?? (m.sheetNumber !== null ? `Лист ${m.sheetNumber}` : null);
    const pieces = m.page.pieces.length;
    if (m.kind === "cover") {
      attributes.push({
        page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "not_applicable",
        fact: `кусков текста: ${pieces}`, criterion: "обложка альбома — не лист, штамп не требуется",
        explanation: `Страница определена как обложка («${m.titlePiece ?? m.page.pieces[0] ?? "без текста"}»).`,
        needs: [],
      });
      continue;
    }
    if (m.kind === "unknown") {
      // ревью 482 №5/№6/№7: страница не отнесена листу (заголовок + штамп) —
      // свидетельств о штампе нет или они неоднозначны, только unknown
      if (m.sheetNumber !== null) {
        // отдельный фрагмент «Лист N» вне штампа не доказывает штамп
        attributes.push({
          page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "unknown",
          fact: `«Лист ${m.sheetNumber}» найдено в тексте, но страница не отнесена к листу по заголовку`,
          criterion: "в тексте страницы есть штамп «Лист N»",
          explanation: `Отдельная ссылка на номер листа (строка оглавления, примечание или перекрёстная ссылка) не доказывает наличие штампа: страница не отнесена ни к одному листу альбома. Проверить визуально.`,
          needs: ["определить назначение страницы и сверить штамп визуально"],
        });
      } else if (pieces === 0) {
        attributes.push({
          page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "unknown",
          fact: "текст страницы не извлечён (0 кусков)", criterion: "в тексте страницы есть штамп «Лист N»",
          explanation: "Текст страницы не извлечён: вся графика могла быть отрисована кривыми. Наличие штампа проверить визуально.",
          needs: ["сверить наличие штампа и номера листа визуально"],
        });
      } else if (m.page.decode_errors > 0) {
        // уверенность по странице (ревью 474 №6): частично читаемый текст не
        // доказывает отсутствие штампа
        attributes.push({
          page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "unknown",
          fact: `текст страницы читается частично (показов с ошибками декодирования: ${m.page.decode_errors})`,
          criterion: "в тексте страницы есть штамп «Лист N»",
          explanation: "Текст страницы декодирован с ошибками (недекодируемый поток, коды вне ToUnicode): штампа в извлечённом тексте нет, но отсутствие утверждать нельзя. Проверить визуально.",
          needs: ["сверить наличие штампа и номера листа визуально"],
        });
      } else if (m.titlePiece !== null) {
        // ревью 482 №5: точный заголовок без штампа — отсутствие штампа в
        // тексте не доказано (штамп мог быть отрисован кривыми)
        attributes.push({
          page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "unknown",
          fact: `заголовок «${m.titlePiece}» найден, штампа «Лист N» в тексте нет`,
          criterion: "в тексте страницы есть штамп «Лист N»",
          explanation: "Точный фрагмент названия листа найден, но без штампа «Лист N» страница листу не присвоена: это мог быть заголовок листа со штампом, отрисованным кривыми, либо строка оглавления/примечания. Проверить визуально.",
          needs: ["определить назначение страницы и сверить штамп визуально"],
        });
      } else {
        // ревью 479 №6: страница не отнесена ни к листу, ни к обложке —
        // свидетельства именно об отсутствии штампа нет
        attributes.push({
          page: m.page.page, sheet: null, check: "Штамп/номер листа", status: "unknown",
          fact: `кусков текста: ${pieces}, страница не отнесена к листу`,
          criterion: "в тексте страницы есть штамп «Лист N»",
          explanation: "Страница содержит текст, но не отнесена ни к одному листу альбома: её назначение не установлено, отсутствие штампа утверждать нельзя. Проверить визуально.",
          needs: ["определить назначение страницы и сверить наличие штампа визуально"],
        });
      }
      continue;
    }
    // лист подтверждён точным заголовком и штампом «Лист N» (ревью 482 №5)
    attributes.push({
      page: m.page.page, sheet: sheetTitleOf(m), check: "Штамп/номер листа", status: "pass",
      fact: `Лист ${m.sheetNumber}`, criterion: "в тексте страницы есть штамп «Лист N»",
      explanation: `Номер листа найден в тексте страницы вместе с заголовком.`,
      needs: [],
    });
  }

  // легенда — на листах, которые нужны по модели и найдены в файле.
  // Ревью 479 №7: легенда проверяется на КАЖДОЙ странице листа — легенда на
  // одной странице не покрывает остальные страницы того же листа.
  // Ревизия 482 №7: один заголовок «Условные обозначения» без записей (страница,
  // состоящая только из заголовка легенды и номера листа) — не pass
  for (const row of rows) {
    if (row.applicable !== "yes" || row.present !== true) continue;
    for (const pageNum of row.pages) {
      const page = pdf.pages[pageNum - 1]!;
      const lp = legendPieces(page);
      // куски страницы помимо заголовка легенды, штампа и названий листов:
      // записи легенды или прочий контент листа (ревью 482 №7)
      const contentPieces = page.pieces.filter((p) => {
        const n = norm(p);
        return n !== "" && !LEGEND_RE.test(n) && !SHEET_NUMBER_RE.test(n) && !normTitles.has(n);
      });
      if (lp.found.length > 0 && contentPieces.length > 0) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Легенда (условные обозначения)", status: "pass",
          fact: `кусок «${lp.found[0]}»`,
          criterion: "на листе есть легенда, если в модели есть сущности листа",
          explanation: "Легенда найдена в тексте страницы вместе с другим содержимым листа.",
          needs: [],
        });
      } else if (lp.found.length > 0) {
        // ревью 482 №7: только заголовок легенды — записей не найдено
        attributes.push({
          page: pageNum, sheet: row.title, check: "Легенда (условные обозначения)", status: "unknown",
          fact: `заголовок «${lp.found[0]}» без записей легенды`,
          criterion: "на листе есть легенда, если в модели есть сущности листа",
          explanation: `На странице ${pageNum} есть только заголовок легенды; сами условные обозначения (записи) в тексте не найдены — страница могла оказаться отдельным листом легенды или оглавлением. Сверить визуально.`,
          needs: ["сверить легенду листа визуально; при необходимости дополнить легенду вручную"],
        });
      } else if (lp.negated.length > 0) {
        // «Условные обозначения отсутствуют» — не легенда (ревью 474 №7)
        attributes.push({
          page: pageNum, sheet: row.title, check: "Легенда (условные обозначения)", status: "unknown",
          fact: `в тексте страницы есть отрицание: «${lp.negated[0]}»`,
          criterion: "на листе есть легенда, если в модели есть сущности листа",
          explanation: `В тексте страницы ${pageNum} написано, что условных обозначений нет, самой легенды не найдено. Сущности вида листа в модели есть (${row.basis}).`,
          needs: ["сверить легенду листа визуально; при необходимости дополнить легенду вручную"],
        });
      } else {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Легенда (условные обозначения)", status: "unknown",
          fact: "легенда в тексте страницы не найдена",
          criterion: "на листе есть легенда, если в модели есть сущности листа",
          explanation: `Сущности вида листа в модели есть (${row.basis}), но «условные обозначения» в тексте страницы ${pageNum} не найдены${row.pages.length > 1 ? " (легенда на другой странице листа её не заменяет)" : ""}. В альбоме remplanner легенда печатается не для всех листов; проверка по тексту PDF.`,
          needs: ["сверить легенду листа визуально; при необходимости дополнить легенду вручную"],
        });
      }
    }
  }

  // размеры — на плане обмера (Исходный план) и монтажных планах (Демонтаж, Перегородки)
  for (const key of ["a", "b", "c"] as const) {
    const row = rows.find((r) => r.key === key);
    if (!row || row.pages.length === 0 || row.applicable === "no") continue;
    for (const pageNum of row.pages) {
      const page = pdf.pages[pageNum - 1]!;
      if (hasDimensionContext(page)) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "pass",
          fact: `числовые размерные подписи есть в тексте страницы (${numericPieces(page).length || "высотные отметки"})`,
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Найден контекст размерных подписей: несколько числовых надписей или высотная отметка «H=…».",
          needs: [],
        });
      } else if (page.pieces.length === 0) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "unknown",
          fact: "текст страницы не извлечён", criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Текст страницы не извлечён; размеры могли быть отрисованы кривыми. Проверить визуально.",
          needs: ["сверить наличие размеров на плане визуально"],
        });
      } else if (page.decode_errors > 0) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "unknown",
          fact: `текст страницы читается частично (показов с ошибками декодирования: ${page.decode_errors})`,
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Текст страницы декодирован с ошибками: размерные подписи в извлечённом тексте не найдены, но отсутствие утверждать нельзя. Проверить визуально.",
          needs: ["сверить наличие размеров на плане визуально"],
        });
      } else if (numericPieces(page).length >= 1) {
        // назначение единственной числовой надписи (например, год «2026»)
        // по тексту не различается (ревью 474 №7)
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "unknown",
          fact: `единственная числовая надпись «${numericPieces(page)[0]}» — контекста размерной линии нет`,
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "В тексте страницы одно число без контекста размерной линии или высотной отметки: по извлечённому тексту назначение надписи не различается. Проверить визуально.",
          needs: ["сверить наличие размеров на плане визуально"],
        });
      } else {
        // ревью 482 №6/№7: отсутствие размеров по тексту не доказано —
        // размеры могли быть отрисованы кривыми, conflict ложный
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "unknown",
          fact: "числовых размерных подписей в тексте страницы нет",
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Размерные подписи в тексте страницы не найдены, но размеры могли быть отрисованы кривыми — отсутствие по извлечённому тексту не доказано. Сверить визуально.",
          needs: ["сверить наличие размеров на плане визуально"],
        });
      }
    }
  }

  // ------------------------------------------------- чего в альбоме нет вовсе
  const albumText = pdf.pages.map(pageText).join("\n");
  const manual: ManualRow[] = [
    {
      status: "unknown",
      check: "Узлы и примыкания (гидроизоляция, пирог пола, примыкания сантехники)",
      fact: scanFound(albumText, /узел|узл[аоы]|примыкани|пирог/),
      explanation: "В альбоме remplanner узлов нет; зоны гидроизоляции/стяжки на плане — не пирог и не узлы примыканий. Отметки, материалы, монтажные требования и ответственный за узел — из проекта/решения проектировщика.",
      needs: ["дополнить вручную: узлы с отметками, материалами, монтажными требованиями и ответственным"],
    },
    {
      status: "unknown",
      check: "Спецификации и ведомости (мебель, техника, материалы)",
      fact: scanFound(albumText, /спецификаци|ведомост/),
      explanation: "В альбоме remplanner спецификаций и ведомостей нет; альбом не заменяет закупочную ведомость.",
      needs: ["дополнить вручную: спецификации/ведомости по мебели, технике и материалам"],
    },
    {
      status: "unknown",
      check: "Перечень открытых вопросов и исключений",
      fact: scanFound(albumText, /открыт\w+ вопрос|исключени|незакрыт/),
      explanation: "Перечень незакрытых вопросов и явных исключений (что решено отступить и почему) в альбоме не формируется.",
      needs: ["дополнить вручную: перечень открытых вопросов, исключений и кто/когда закрывает"],
    },
    {
      status: "unknown",
      check: "Ревизия комплекта (дата, версия модели, автор)",
      fact: scanFound(albumText, /ревизи|версия комплекта/),
      explanation: "В альбоме remplanner нет ревизии комплекта: по файлу нельзя установить, какой версии модели он соответствует. Ревизию вести вручную рядом с файлом.",
      needs: ["дополнить вручную: ревизия комплекта (дата, версия модели, автор, изменения)"],
    },
    {
      status: "unknown",
      check: "Точки контрольного обмера и приёмки скрытых работ",
      fact: scanFound(albumText, /контрольн\w* обмер|скрыт\w+ работ|акт скрыт/),
      explanation: "Точки контрольного обмера и приёмки скрытых работ (стяжка, гидроизоляция, штробы, заделка стояков) в альбоме не предусматриваются — фиксируются вручную до закрытия работ.",
      needs: ["дополнить вручную: точки контрольного обмера и приёмки скрытых работ с ответственными"],
    },
  ];

  const pages: PageRevision[] = matches.map((m) => ({
    page: m.page.page,
    kind: m.kind,
    title: m.titlePiece ?? null,
    sheet_number: m.sheetNumber,
    text_pieces: m.page.pieces.length,
  }));

  const revision = { ...file, pdf_version: pdf.version, pages: pdf.pages.length };
  return {
    read_only: true,
    file: revision,
    model_basis: modelBasis,
    sheets: rows,
    attributes,
    manual,
    pages,
  };
}

function sheetTitleOf(m: PageMatch): string | null {
  return m.titlePiece ?? (m.sheetNumber !== null ? `Лист ${m.sheetNumber}` : null);
}

function scanFound(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m ? `в тексте альбома найдено «${m[0]}» (сверить контекст)` : null;
}
