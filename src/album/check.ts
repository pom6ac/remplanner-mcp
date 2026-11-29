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
const LEGEND_RE = /условные обозначения|обозначения отделки/;
/** Страница без штампа, но с размерными подписями — кандидат в «Исходный план». */
const DIM_TEXT_RE = /^(?:H\s*=)?\s*\d{2,}(?:[.,]\d+)?$/i;

type PageMatch = {
  page: PdfPageText;
  kind: "sheet" | "cover" | "unknown";
  /** Кусок-заголовок, по которому страница отнесена к листу. */
  titlePiece: string | null;
  sheetNumber: number | null;
};

function matchPages(pdf: PdfText, titles: Array<[string, SheetRow]>): PageMatch[] {
  return pdf.pages.map((page) => {
    let sheetNumber: number | null = null;
    let titlePiece: string | null = null;
    let bestLen = 0;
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
      for (const [normTitle] of titles) {
        if (n === normTitle || n.startsWith(normTitle + " ") || n.startsWith(normTitle + ".") || n.startsWith(normTitle + " (")) {
          if (normTitle.length > bestLen) {
            bestLen = normTitle.length;
            titlePiece = piece;
          }
        }
      }
    }
    const kind = titlePiece !== null ? "sheet" : isCover && sheetNumber === null ? "cover" : sheetNumber !== null ? "sheet" : "unknown";
    return { page, kind, titlePiece, sheetNumber } as PageMatch;
  });
}

function pageText(page: PdfPageText): string {
  return norm(page.pieces.join("\n"));
}

/** Есть ли на странице размерные подписи (числовые куски, как «310» / «H=310»). */
function hasDimensionText(page: PdfPageText): boolean {
  return page.pieces.some((p) => DIM_TEXT_RE.test(p.trim()) && /\d{2,}/.test(p));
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
  const matches = matchPages(pdf, titles);

  // страницы к строкам листов
  for (const m of matches) {
    if (m.kind === "cover" || m.kind === "unknown") continue;
    const n = m.titlePiece !== null ? norm(m.titlePiece) : null;
    // лист с номером штампа, но без узнаваемого заголовка, остаётся неназначенным
    const row = n !== null
      ? titles.find(([t]) => t === n || n.startsWith(t + " ") || n.startsWith(t + ".") || n.startsWith(t + " ("))?.[1]
      : undefined;
    if (row) {
      row.present = true;
      row.pages.push(m.page.page);
    }
  }

  // лист «Исходный план»: заголовок в альбоме remplanner отрисован кривыми.
  // Страница без штампа и заголовка, но с размерными подписями, — кандидат:
  // честный unknown с фактом, не pass.
  const sheetA = rows.find((r) => r.key === "a");
  if (sheetA && sheetA.present !== true) {
    const candidate = matches.find(
      (m) => m.kind === "unknown" && m.page.pieces.length > 0 && hasDimensionText(m.page) && m.sheetNumber === null,
    );
    if (candidate) {
      sheetA.present = null;
      sheetA.pages.push(candidate.page.page);
    }
  }

  // страницы, не отнесённые ни к одному листу: если текст файла не извлекается
  // вовсе — состав неизвестен (unknown), а не «листов нет» (conflict);
  // иначе страница просто не найдена. Строки с кандидатом (present=null при
  // найденной странице-кандидате) остаются unknown.
  const readable = pdf.pages.some((p) => p.pieces.length > 0);
  for (const row of rows) {
    if (row.present !== null || row.pages.length > 0) continue;
    if (!readable) {
      row.status = "unknown";
      row.explanation = `Текст PDF не извлекается ни с одной страницы — состав листов по заголовкам определить нельзя. ${row.basis}.`;
      continue;
    }
    row.present = false;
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
    } else if (row.present === null) {
      row.status = "unknown";
      row.explanation = `Нужен (${row.basis}), но заголовок листа в тексте PDF не найден, а страница без заголовка есть (стр. ${row.pages.join(", ") || "—"}). Отнести страницу к листу визуально: в старых альбомах remplanner заголовок/штамп могли быть отрисованы кривыми.`;
    } else {
      row.status = "conflict";
      row.explanation = `Нужен и нет: заголовок листа в тексте PDF не найден. ${row.basis}.`;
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
    if (m.sheetNumber !== null) {
      attributes.push({
        page: m.page.page, sheet: sheetTitleOf(m), check: "Штамп/номер листа", status: "pass",
        fact: `Лист ${m.sheetNumber}`, criterion: "в тексте страницы есть штамп «Лист N»",
        explanation: `Номер листа найден в тексте страницы.`,
        needs: [],
      });
    } else if (pieces === 0) {
      attributes.push({
        page: m.page.page, sheet: sheetTitleOf(m), check: "Штамп/номер листа", status: "unknown",
        fact: "текст страницы не извлечён (0 кусков)", criterion: "в тексте страницы есть штамп «Лист N»",
        explanation: "Текст страницы не извлечён: вся графика могла быть отрисована кривыми. Наличие штампа проверить визуально.",
        needs: ["сверить наличие штампа и номера листа визуально"],
      });
    } else {
      attributes.push({
        page: m.page.page, sheet: sheetTitleOf(m), check: "Штамп/номер листа", status: "conflict",
        fact: `кусков текста: ${pieces}`, criterion: "в тексте страницы есть штамп «Лист N»",
        explanation: "Штампа «Лист N» в тексте страницы нет. Проверка по тексту PDF: штамп мог быть отрисован кривыми — сверить визуально; если штампа действительно нет, дополнить комплект вручную.",
        needs: ["подтвердить визуально отсутствие штампа; при необходимости дополнить комплект листом со штампом"],
      });
    }
  }

  // легенда — на листах, которые нужны по модели и найдены в файле
  for (const row of rows) {
    if (row.applicable !== "yes" || row.present !== true) continue;
    const pages = row.pages.map((n) => pdf.pages[n - 1]!).filter(Boolean);
    const withLegend = pages.filter((p) => LEGEND_RE.test(pageText(p)));
    if (withLegend.length > 0) {
      attributes.push({
        page: null, sheet: row.title, check: "Легенда (условные обозначения)", status: "pass",
        fact: `стр. ${withLegend.map((p) => p.page).join(", ")}`,
        criterion: "на листе есть легенда, если в модели есть сущности листа",
        explanation: `Легенда найдена в тексте страницы.`,
        needs: [],
      });
    } else {
      attributes.push({
        page: null, sheet: row.title, check: "Легенда (условные обозначения)", status: "unknown",
        fact: "легенда в тексте страниц не найдена",
        criterion: "на листе есть легенда, если в модели есть сущности листа",
        explanation: `Сущности вида листа в модели есть (${row.basis}), но «условные обозначения» в тексте страниц ${row.pages.join(", ")} не найдены. В альбоме remplanner легенда печатается не для всех листов; проверка по тексту PDF.`,
        needs: ["сверить легенду листа визуально; при необходимости дополнить легенду вручную"],
      });
    }
  }

  // размеры — на плане обмера (Исходный план) и монтажных планах (Демонтаж, Перегородки)
  for (const key of ["a", "b", "c"] as const) {
    const row = rows.find((r) => r.key === key);
    if (!row || row.pages.length === 0 || row.applicable === "no") continue;
    for (const pageNum of row.pages) {
      const page = pdf.pages[pageNum - 1]!;
      if (hasDimensionText(page)) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "pass",
          fact: "числовые размерные подписи есть в тексте страницы",
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Числовые размерные подписи найдены в тексте страницы.",
          needs: [],
        });
      } else if (page.pieces.length === 0) {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "unknown",
          fact: "текст страницы не извлечён", criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Текст страницы не извлечён; размеры могли быть отрисованы кривыми. Проверить визуально.",
          needs: ["сверить наличие размеров на плане визуально"],
        });
      } else {
        attributes.push({
          page: pageNum, sheet: row.title, check: "Размерные подписи на плане", status: "conflict",
          fact: "числовых размерных подписей в тексте страницы нет",
          criterion: "на плане обмера/монтажа есть размеры",
          explanation: "Размерные подписи в тексте страницы не найдены: план без размеров бригаде не хватает. Проверка по тексту PDF — размеры могли быть отрисованы кривыми, сверьте визуально.",
          needs: ["подтвердить наличие размеров; при их отсутствии добавить размерный план вручную"],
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