// Минимальный офлайн-читатель текста PDF-альбома (этап 470, P2). Без новых
// зависимостей: PDF альбома remplanner пишет клиентский jsPDF (PDF 1.4, обычный
// xref, без объектных потоков и XObject), поэтому достаточно пройтись по
// объектам файла, распаковать потоки (FlateDecode через node:zlib) и собрать
// текстовые операторы страниц (Tj/TJ) с декодированием по ToUnicode CMap
// шрифта (Tf-переключения). Заголовки листов и штамп в альбоме remplanner —
// это текст (шрифт Arial с ToUnicode), размерные подписи — Isocpeur; заголовок
// листа «Исходный план» отрисован кривыми — текстом его нет (пробы
// scripts/probes 470, отчёт .orca-reports/470-p2.md).
//
// Это НЕ общий PDF-парсер: поддержано то, что реально встречается в альбомах
// remplanner (jsPDF) и в синтетических фикстурах тестов. Всё прочее —
// диагностируемый отказ или неизвестный результат, без молчаливой лжи.
//
// Бюджеты разбора (ревью 474 №1): распакованный объём каждого потока и всего
// документа, объём декодированного текста, число записей CMap и прерываемый
// дедлайн ограничены; превышение — INVALID_ARGUMENT. Недекодируемый поток
// (ошибка фильтра) не читается как текст: страница помечается decode_errors,
// проверки по ней дают unknown, а не ложный вердикт.
import { inflateRawSync, inflateSync } from "node:zlib";
import { Worker } from "node:worker_threads";
import { McpError } from "../errors.ts";

export type PdfPageText = {
  /** Номер страницы с 1, в порядке дерева страниц. */
  page: number;
  /** MediaBox, pt (если указан). */
  media_box: [number, number, number, number] | null;
  /** Текстовые куски в порядке вывода (кусок = строка одного показа Tj/TJ). */
  pieces: string[];
  /** BaseFont-имена использованных шрифтов (диагностика). */
  fonts_used: string[];
  /**
   * Число показов текста и потоков содержимого, декодированных с ошибкой
   * (код вне ToUnicode, недекодируемый CMap или поток фильтра). 0 — текст
   * страницы извлечён полностью и без неопределённостей.
   */
  decode_errors: number;
};

export type PdfText = {
  /** Версия из заголовка (%PDF-1.4 → "1.4"). */
  version: string;
  pages: PdfPageText[];
};

type PdfObj = { dict: string; stream: Buffer | null };

/** Максимум на файл PDF в памяти парсера (альбом ~0.5 МБ, запас ×100). */
const MAX_PDF_BYTES = 50 * 1024 * 1024;

/** Лимиты разбора PDF (ревью 474 №1): можно сузить в тестах и вызывающим кодом. */
export type PdfParseLimits = {
  /** Лимит исходного файла (дубль гарда file.ts — для CLI-входа без file.ts). */
  maxFileBytes?: number;
  /** Лимит распакованного объёма ОДНОГО потока. */
  maxStreamBytes?: number;
  /** Лимит суммарного распакованного объёма потоков документа. */
  maxTotalStreamBytes?: number;
  /** Лимит суммарного декодированного текста, символов. */
  maxTextChars?: number;
  /** Лимит числа записей одного ToUnicode CMap. */
  maxCmapEntries?: number;
  /** Дедлайн разбора, мс. */
  deadlineMs?: number;
};

const DEFAULT_LIMITS: Required<PdfParseLimits> = {
  maxFileBytes: MAX_PDF_BYTES,
  maxStreamBytes: 64 * 1024 * 1024,
  maxTotalStreamBytes: 256 * 1024 * 1024,
  maxTextChars: 16 * 1024 * 1024,
  maxCmapEntries: 200_000,
  deadlineMs: 15_000,
};

/** Бюджет разбора: счётчики объёмов и дедлайн; превышение — INVALID_ARGUMENT. */
type ParseBudget = {
  limits: Required<PdfParseLimits>;
  /** Суммарный объём обработанных потоков: вход потока + результат распаковки
   * (ревью 479 №1: учитывается КАЖДЫЙ поток, включая несжатые, до выделений). */
  totalStreamBytes: number;
  textChars: number;
  /** Суммарное число записей CMap ПО ВСЕМУ документу (ревью 479 №1: лимит
   * не должен действовать на отдельную карту — шрифтов и повторов много). */
  cmapEntries: number;
  deadline: number;
};

function budgetFail(detail: string): never {
  throw new McpError("INVALID_ARGUMENT", `PDF не разобран: ${detail}`);
}

function addStream(b: ParseBudget, n: number): void {
  b.totalStreamBytes += n;
  if (b.totalStreamBytes > b.limits.maxTotalStreamBytes) {
    budgetFail(`суммарный объём обработанных потоков превысил лимит ${b.limits.maxTotalStreamBytes} байт`);
  }
}

function addText(b: ParseBudget, n: number): void {
  b.textChars += n;
  if (b.textChars > b.limits.maxTextChars) {
    budgetFail(`суммарный объём декодированного текста превысил лимит ${b.limits.maxTextChars} символов`);
  }
}

/**
 * Проверка бюджета текста ДО наращивания строки (ревью 479 №1: лимит не должен
 * проверяться после материализации строки — строка может быть гигантской).
 */
function textRoom(b: ParseBudget, extra: number): void {
  if (b.textChars + extra > b.limits.maxTextChars) {
    budgetFail(`суммарный объём декодированного текста превысит лимит ${b.limits.maxTextChars} символов`);
  }
}

/**
 * Проверка ТЕКУЩЕГО накопителя показа текста ДО наращивания (ревью 482 №1):
 * рост одной строки Tj или TJ-массива ограничен лимитом потока — большой
 * аккумулятор не материализуется до отказа.
 */
function showRoom(b: ParseBudget, used: number, extra: number): void {
  if (used + extra > b.limits.maxStreamBytes) {
    budgetFail(`объём одного показа текста превысит лимит ${b.limits.maxStreamBytes} байт`);
  }
}

/** Проверка дедлайна на границе шага разбора (ревью 474 №1: прерываемый дедлайн). */
function tick(b: ParseBudget): void {
  if (Date.now() >= b.deadline) budgetFail(`не уложился в дедлайн разбора ${b.limits.deadlineMs} мс`);
}

function safeInt(v: number): number | null {
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** Строка литерала PDF с раскрытием escape-последовательностей → байты. */
function literalBytes(raw: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out.push(ch.charCodeAt(0) & 0xff);
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      let oct = next;
      while (oct.length < 3 && raw[i + 1] !== undefined && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") oct += raw[++i]!;
      out.push(parseInt(oct, 8) & 0xff);
      continue;
    }
    // \n \r \t \b \f и любые прочие (\( \\ и т. п.) — сам символ
    const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
    out.push(map[next] ?? next.charCodeAt(0));
  }
  return out;
}

function hexBytes(raw: string): number[] {
  const hex = raw.replace(/[^0-9A-Fa-f]/g, "");
  const out: number[] = [];
  // неполный последний байт дополняется нулём (PDF spec 7.3.4.3)
  for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2).padEnd(2, "0"), 16));
  return out;
}

type FontInfo = {
  base: string;
  /** Код → текст; ширина кода — codeBytes. */
  cmap: Map<number, string> | null;
  /** Ширина кода в байтах: из hex-размера ключей ToUnicode или Identity-H. */
  codeBytes: 1 | 2;
  /** Поток ToUnicode не декодирован — текст этим шрифтом неизвестен. */
  cmapFailed: boolean;
  /**
   * Кодовое пространство из begincodespacerange (этап 483, ревью 482 №4):
   * диапазоны в порядке объявления; null — кодовое пространство не объявлено
   * (ширина кода — codeBytes). СМЕШАННОЕ пространство (однобайтовые и
   * двухбайтовые диапазоны) разбирается ПОКОДОВО, а не одной шириной на шрифт:
   * два однобайтовых кода больше не склеиваются в существующий двухбайтовый
   * ключ, код вне всех диапазонов — неопределённость.
   */
  ranges: Array<{ lo: number; hi: number; bytes: number }> | null;
};

function emptyFont(base: string, codeBytes: 1 | 2 = 1, cmapFailed = false): FontInfo {
  return { base, cmap: null, codeBytes, cmapFailed, ranges: null };
}

/**
 * Разобрать ToUnicode CMap. Кодовое ПРОСТРАНСТВО (begincodespacerange,
 * ревью 479 №4) даёт диапазоны для покодовой ширины (ревью 482 №4), затем
 * hex-размер КЛЮЧЕЙ: подмножество шрифта с кодами 0001… даёт 4 hex-цифры →
 * двухбайтовый код (ревью 474 №4).
 * Лимит записей — СУММАРНЫЙ по документу (ревью 479 №1: карта-получатели
 * не материализуется до проверки, повторные карты одного шрифта считаются),
 * границы диапазонов проверяются.
 */
function parseCmap(text: string, b: ParseBudget): {
  map: Map<number, string>;
  codeBytes: 1 | 2;
  ranges: Array<{ lo: number; hi: number; bytes: number }> | null;
} {
  const map = new Map<number, string>();
  const utf16 = (hex: string): string => {
    let out = "";
    const h = hex.replace(/[^0-9A-Fa-f]/g, "");
    for (let i = 0; i + 3 < h.length; i += 4) out += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    return out;
  };
  // кодовое пространство (ревью 479 №4): фактическая ширина кода из диапазонов
  const ranges: Array<{ lo: number; hi: number; bytes: number }> = [];
  for (const m of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const p of m[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const loHex = p[1]!.replace(/[^0-9A-Fa-f]/g, "");
      const hiHex = p[2]!.replace(/[^0-9A-Fa-f]/g, "");
      const lo = safeInt(parseInt(loHex, 16));
      const hi = safeInt(parseInt(hiHex, 16));
      if (lo === null || hi === null || hi < lo) continue;
      // ширина диапазона — по hex-размеру; >2 байта не декодируем (неопределённость)
      const bytes = Math.max(1, Math.min(2, Math.ceil(loHex.length / 2)));
      ranges.push({ lo, hi, bytes: hiHex.length > 4 ? 3 : bytes });
    }
  }
  const put = (code: number, dst: string): void => {
    b.cmapEntries++;
    if (b.cmapEntries > b.limits.maxCmapEntries) {
      budgetFail(`ToUnicode CMap превышает лимит ${b.limits.maxCmapEntries} записей по всему документу`);
    }
    map.set(code, dst);
  };
  let maxKeyHex = 0;
  for (const m of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of m[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const code = safeInt(parseInt(p[1]!, 16));
      if (code === null) continue;
      maxKeyHex = Math.max(maxKeyHex, p[1]!.length);
      put(code, utf16(p[2]!));
    }
  }
  for (const m of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const p of m[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = safeInt(parseInt(p[1]!, 16));
      const hi = safeInt(parseInt(p[2]!, 16));
      const base = safeInt(parseInt(p[3]!, 16));
      if (lo === null || hi === null || base === null) continue;
      maxKeyHex = Math.max(maxKeyHex, p[1]!.length);
      // целочисленные границы (ревью 474 №1): диапазон ограничен, база — Unicode
      if (hi < lo || hi - lo > 65535 || base > 0x10ffff || base + (hi - lo) > 0x10ffff) continue;
      for (let c = lo; c <= hi; c++) put(c, String.fromCharCode(base + c - lo));
    }
    for (const p of m[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      const lo = safeInt(parseInt(p[1]!, 16));
      if (lo === null) continue;
      maxKeyHex = Math.max(maxKeyHex, p[1]!.length);
      // массив получателей НЕ материализуется до проверки лимита (ревью 479 №1):
      // каждая запись проходит через put со счётчиком документа
      let idx = 0;
      for (const x of p[3]!.matchAll(/<([0-9A-Fa-f]+)>/g)) {
        put(lo + idx, utf16(x[1]!));
        idx++;
      }
    }
  }
  // фактический codespace приоритетнее эвристики по hex-размеру ключей;
  // ширина по умолчанию (без диапазонов) — из hex-размера ключей
  const codeBytes: 1 | 2 = ranges.some((r) => r.bytes === 2) || maxKeyHex > 2 ? 2 : 1;
  return { map, codeBytes, ranges: ranges.length > 0 ? ranges : null };
}

/** Сбалансированный блок << … >> от позиции start (индекс "/"). Возвращает конец ">>". */
function dictEnd(s: string, start: number): number {
  let depth = 0;
  for (let i = start; i < s.length - 1; i++) {
    if (s[i] === "<" && s[i + 1] === "<") {
      depth++;
      i++;
    } else if (s[i] === ">" && s[i + 1] === ">") {
      depth--;
      i++;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Словарь по ссылке "N 0 R" или inline-словарю, начиная с индекса ключа. */
function dictAfter(s: string, keyIdx: number, objs: Map<number, PdfObj>): string | null {
  const rest = s.slice(keyIdx);
  const ref = rest.match(/^\/\w+\s+(\d+)\s+0\s+R\b/);
  if (ref) return objs.get(Number(ref[1]))?.dict ?? null;
  const inline = rest.indexOf("<<");
  if (inline === -1) return null;
  const end = dictEnd(rest, inline);
  return end === -1 ? null : rest.slice(inline, end + 2);
}

/**
 * Шрифт по ссылке. CMap-потоки разбираются один раз на шрифт (кэш по номеру
 * объекта — ревью 474 №1: повторные ссылки не переразбирают CMap). Identity
 * ищется и в BaseFont, и в /Encoding (ревью 479 №4: для CID-шрифта Identity-H
 * задаётся именно в Encoding).
 */
function fontInfo(num: number, objs: Map<number, PdfObj>, cache: Map<number, FontInfo>, b: ParseBudget): FontInfo {
  const cached = cache.get(num);
  if (cached) return cached;
  // отсутствующий объект — редкий путь, в кэш не пишем
  const build = (): FontInfo => {
    const obj = objs.get(num);
    if (!obj) return emptyFont("?");
    const base = obj.dict.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1] ?? "?";
    // Identity-H — двухбайтовые CID-коды даже без ToUnicode: и в BaseFont, и в
    // /Encoding (ревью 479 №4)
    const identity = /Identity-[HV]/.test(base) || /\/Encoding\s*\/Identity-[HV]\b/.test(obj.dict);
    const codeBytes: 1 | 2 = identity ? 2 : 1;
    const toU = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R\b/);
    if (!toU) return emptyFont(base, codeBytes);
    const src = objs.get(Number(toU[1]));
    if (!src?.stream) return emptyFont(base, codeBytes);
    const data = streamBuf(src, b);
    if (!data.ok) return emptyFont(base, codeBytes, true);
    try {
      const { map, codeBytes: width, ranges } = parseCmap(data.data.toString("latin1"), b);
      return { base, cmap: map, codeBytes: Math.max(codeBytes, width) as 1 | 2, cmapFailed: false, ranges };
    } catch (e) {
      if (e instanceof McpError) throw e;
      return emptyFont(base, codeBytes, true);
    }
  };
  const info = build();
  cache.set(num, info);
  return info;
}

/** Данные потока: результат фильтра, либо ok=false (без чтения сырых байт как текста). */
type StreamData = { data: Buffer; ok: true } | { data: null; ok: false; error: string };

/** Распаковка потока по /Filter с лимитом на поток и на документ (ревью 474 №1).
 * Учитывается КАЖДЫЙ обработанный поток — вход и результат — ДО выделений
 * (ревью 479 №1). Неподдерживаемый фильтр (включая массивы фильтров) —
 * неизвестный результат (ok=false), сырые байты текстом НЕ читаются;
 * ошибка декодирования — тоже неизвестный результат. Ревизия 483 (ревью 482 №1):
 * лимит потока maxStreamBytes проверяется и на пути БЕЗ фильтра, а распаковка
 * ограничена не только лимитом потока, но и ОСТАТКОМ суммарного бюджета —
 * доступный объём проверяется до выделения, а не после. */
function streamBuf(obj: PdfObj, b: ParseBudget): StreamData {
  const buf = obj.stream ?? Buffer.alloc(0);
  // /Filter может быть именем или МАССИВОМ имён (ревью 479 №1: массив фильтров
  // раньше не замечался — сырые байты уходили в текст с ok=true)
  const filterSpec = obj.dict.match(/\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/)?.[1];
  const names = filterSpec === undefined ? [] : [...filterSpec.matchAll(/[A-Za-z0-9]+/g)].map((m) => m[0]);
  if (names.length > 1 || (names.length === 1 && names[0] !== "FlateDecode")) {
    return {
      data: null,
      ok: false,
      error: names.length > 1
        ? `массив фильтров не поддерживается (${names.join(", ")})`
        : `неподдерживаемый фильтр потока: ${names[0]}`,
    };
  }
  if (names.length === 0) {
    // поток без фильтра тоже учитывается в бюджете ДО передачи дальше, и лимит
    // ОДНОГО потока действует на него так же, как на сжатый (ревью 482 №1)
    if (buf.length > b.limits.maxStreamBytes) {
      budgetFail(`объём потока превысил лимит ${b.limits.maxStreamBytes} байт`);
    }
    addStream(b, buf.length);
    return { data: buf, ok: true };
  }
  // вход сжатого потока — в бюджет до распаковки (объём работы до выделений)
  addStream(b, buf.length);
  // остаток суммарного бюджета — до выделения результата распаковки (ревью 482 №1):
  // zlib ограничивается минимумом из лимита потока и доступного объёма документа
  const remaining = b.limits.maxTotalStreamBytes - b.totalStreamBytes;
  const cap = Math.min(b.limits.maxStreamBytes, remaining);
  if (cap <= 0) {
    budgetFail(`суммарный объём обработанных потоков превысит лимит ${b.limits.maxTotalStreamBytes} байт`);
  }
  const inflate = (fn: typeof inflateSync): Buffer | null => {
    try {
      return fn(buf, { maxOutputLength: cap });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        budgetFail(`распакованный поток превышает лимит ${cap} байт (возможна zip-бомба)`);
      }
      return null;
    }
  };
  // бюджет проверяется ВНЕ try: отказ по лимиту не маскируется под ошибку фильтра
  const out = inflate(inflateSync) ?? inflate(inflateRawSync);
  if (out === null) {
    return { data: null, ok: false, error: "поток не декодируется (FlateDecode)" };
  }
  addStream(b, out.length);
  return { data: out, ok: true };
}

function objectRefs(block: string): number[] {
  return [...block.matchAll(/(\d+)\s+0\s+R\b/g)].map((m) => Number(m[1]));
}

/** Первый маркер "stream" в [from, to), который не часть "endstream". */
function streamKeyword(s: string, from: number, to: number): number {
  let i = from;
  while ((i = s.indexOf("stream", i)) !== -1 && i < to) {
    const before = i >= 3 ? s.slice(i - 3, i) : "";
    if (before !== "end") return i;
    i += 6;
  }
  return -1;
}

/**
 * Разобрать объекты файла: ключ — номер объекта (номера генераций игнорируются).
 * Скан линейный: секция stream…endstream пропускается целиком, иначе сжатые
 * бинарные данные дают фантомные "N G obj"/"endobj" внутри потока (на реальном
 * альбоме 470: объект 5 «находился» внутри потока объекта 4 — страницы без
 * содержимого). Дедлайн проверяется на каждом объекте.
 */
function parseObjects(s: string, buf: Buffer, b: ParseBudget): Map<number, PdfObj> {
  const objs = new Map<number, PdfObj>();
  const re = /(\d+)\s+\d+\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    tick(b);
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    let pos = bodyStart;
    let streamKw = -1;
    let streamStart = -1;
    let streamEnd = -1;
    let objEnd = -1;
    for (;;) {
      const e = s.indexOf("endobj", pos);
      const st = streamKeyword(s, pos, e === -1 ? s.length : e);
      if (st !== -1) {
        let ds = st + "stream".length;
        if (s[ds] === "\r") ds++;
        if (s[ds] === "\n") ds++;
        const es = s.indexOf("endstream", ds);
        if (es !== -1 && (e === -1 || es < e)) {
          if (streamStart === -1) {
            streamKw = st;
            streamStart = ds;
            streamEnd = es;
          }
          pos = es + "endstream".length;
          continue;
        }
      }
      objEnd = e;
      break;
    }
    const dictEnd = streamStart !== -1 ? streamKw : objEnd !== -1 ? objEnd : s.length;
    const dict = s.slice(bodyStart, dictEnd);
    const stream = streamStart !== -1 ? buf.subarray(streamStart, streamEnd) : null;
    objs.set(num, { dict, stream });
    // продолжаем скан ПОСЛЕ объекта: "N G obj" внутри сжатых данных не матчится
    re.lastIndex = objEnd !== -1 ? objEnd + "endobj".length : s.length;
  }
  return objs;
}

/** Страницы в порядке дерева (Catalog → Pages → Kids, рекурсивно); сбой дерева — по номерам объектов. */
function collectPageNums(objs: Map<number, PdfObj>, b: ParseBudget): number[] {
  const pages: number[] = [];
  const visited = new Set<number>();
  const walk = (num: number): void => {
    if (visited.has(num) || visited.size > 10_000) return;
    visited.add(num);
    const obj = objs.get(num);
    if (!obj) return;
    if (/\/Type\s*\/Page\b/.test(obj.dict)) {
      pages.push(num);
      return;
    }
    const kids = obj.dict.match(/\/Kids\s*\[([^\]]*)\]/);
    if (kids) for (const ref of objectRefs(kids[1]!)) walk(ref);
  };
  let root: number | null = null;
  for (const [num, obj] of objs) {
    tick(b);
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      root = Number(obj.dict.match(/\/Pages\s+(\d+)\s+0\s+R\b/)?.[1] ?? NaN);
      if (Number.isNaN(root)) root = null;
      break;
    }
  }
  if (root !== null) walk(root);
  if (pages.length === 0) {
    // откат: все объекты-страницы по порядку номеров (плоское дерево jsPDF)
    for (const [num, obj] of [...objs.entries()].sort((a, b2) => a[0] - b2[0])) {
      if (/\/Type\s*\/Page\b/.test(obj.dict)) pages.push(num);
    }
  }
  return pages;
}

const CONTENT_TOK =
  /\/(\w+)\s+[-\d.]+\s+Tf\b|\(((?:[^()\\]|\\.)*)\)\s*(Tj|')\b|<([0-9A-Fa-f\s]*)>\s*Tj\b|\[([\s\S]*?)\]\s*TJ\b/g;

/**
 * Декодирование байтов показа текста. Ширина каждого кода определяется
 * ПОКОДОВО из кодового пространства (ревью 482 №4): в смешанном codespace
 * однобайтовый и двухбайтовый коды соседствуют — фиксированная ширина на шрифт
 * склеивала бы однобайтовые коды в существующий двухбайтовый ключ. Код, чей
 * старший байт не входит ни в один диапазон, — неопределённость. Без
 * объявленного кодового пространства ширина — codeBytes шрифта (из
 * кодового пространства ToUnicode / Identity-H / Encoding), а не максимальный
 * числовой ключ (ревью 474 №4). Неуверенность — явная (ревью 479 №4): код вне
 * CMap (В ТОМ ЧИСЛЕ печатный ASCII — карта может быть неполной, её полноту
 * доказать нельзя), недекодируемый CMap, не-ASCII без CMap — uncertain=true.
 * Бюджет текста проверяется ДО наращивания строки (ревью 479 №1).
 */
function decodeBytes(bytes: number[], font: FontInfo | null, b: ParseBudget): { text: string; uncertain: boolean } {
  if (!font || font.cmapFailed) return { text: "", uncertain: true };
  if (!font.cmap) {
    // без ToUnicode: однобайтовый ASCII читается как есть; двухбайтовый код и
    // прочее — неизвестно (ревью 479 №4: ширина кода учитывается и без карты)
    if (font.codeBytes === 2) return { text: "", uncertain: true };
    let out = "";
    for (const byte of bytes) {
      if (byte < 32 || byte > 126) return { text: "", uncertain: true };
      textRoom(b, 1);
      out += String.fromCharCode(byte);
    }
    return { text: out, uncertain: false };
  }
  let out = "";
  let uncertain = false;
  const ranges = font.ranges;
  let i = 0;
  while (i < bytes.length) {
    // ширина очередного кода: диапазон кодового пространства, покрывающий
    // старший байт; без диапазонов — фиксированная ширина шрифта
    let width: number;
    if (ranges !== null && ranges.length > 0) {
      const b0 = bytes[i]!;
      const hit = ranges.find((r) => {
        const loB = r.bytes === 2 ? (r.lo >> 8) & 0xff : r.lo;
        const hiB = r.bytes === 2 ? (r.hi >> 8) & 0xff : r.hi;
        return b0 >= loB && b0 <= hiB;
      });
      if (hit === undefined || hit.bytes > 2) {
        // старший байт вне кодового пространства (или ширина > 2 байт) —
        // неопределённость (ревью 482 №4)
        textRoom(b, 1);
        out += "\uFFFD";
        uncertain = true;
        i++;
        continue;
      }
      width = hit.bytes;
    } else {
      width = font.codeBytes;
    }
    if (width === 2 && i + 1 >= bytes.length) {
      // нечётный хвост двухбайтовой последовательности
      uncertain = true;
      break;
    }
    const code = width === 2 ? (bytes[i]! << 8) | bytes[i + 1]! : bytes[i]!;
    const mapped = font.cmap.get(code);
    if (mapped !== undefined) {
      textRoom(b, mapped.length);
      out += mapped;
      i += width;
      continue;
    }
    // код вне карты — неопределённость без ASCII-фолбэка (ревью 479 №4:
    // неполноту карты доказать нельзя, печатный ASCII-код может значить другое)
    textRoom(b, 1);
    out += "\uFFFD";
    uncertain = true;
    i += width;
  }
  return { text: out, uncertain };
}

function pageFonts(pageDict: string, objs: Map<number, PdfObj>, cache: Map<number, FontInfo>, b: ParseBudget): Map<string, FontInfo> {
  const fonts = new Map<string, FontInfo>();
  const resourcesKey = pageDict.search(/\/Resources\b/);
  if (resourcesKey === -1) return fonts;
  const resources = dictAfter(pageDict, resourcesKey, objs);
  if (!resources) return fonts;
  const fontKey = resources.search(/\/Font\b/);
  if (fontKey === -1) return fonts;
  const fontBlock = dictAfter(resources, fontKey, objs);
  if (!fontBlock) return fonts;
  // элементы: /Имя N 0 R или /Имя << inline >>
  const entryRe = /\/(\w+)\s+(\d+)\s+0\s+R\b|\/(\w+)\s*(<<)/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(fontBlock)) !== null) {
    if (m[1]) fonts.set(m[1], fontInfo(Number(m[2]), objs, cache, b));
    else if (m[3]) {
      const start = fontBlock.indexOf("<<", m.index);
      const end = dictEnd(fontBlock, start);
      if (end !== -1) {
        const inline = fontBlock.slice(start, end + 2);
        const base = inline.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1] ?? "?";
        fonts.set(m[3], emptyFont(base, /Identity-[HV]/.test(base) ? 2 : 1));
      }
    }
  }
  return fonts;
}

/** Потоки содержимого страницы; недекодируемые помечаются (не читаются как текст). */
function pageContentNums(pageDict: string, objs: Map<number, PdfObj>, b: ParseBudget): StreamData[] {
  const key = pageDict.search(/\/Contents\b/);
  if (key === -1) return [];
  const rest = pageDict.slice(key);
  const ref = rest.match(/\/Contents\s+(\d+)\s+0\s+R\b/);
  if (ref) {
    const obj = objs.get(Number(ref[1]));
    return obj?.stream ? [streamBuf(obj, b)] : [];
  }
  const arr = rest.match(/\/Contents\s*\[([^\]]*)\]/);
  if (!arr) return [];
  const out: StreamData[] = [];
  for (const num of objectRefs(arr[1]!)) {
    const obj = objs.get(num);
    if (obj?.stream) out.push(streamBuf(obj, b));
  }
  return out;
}

/**
 * Извлечь текст страниц. Бросает McpError("INVALID_ARGUMENT"), если это не PDF
 * (нет заголовка), страницы не найдены (файл повреждён/усечён) или превышен
 * бюджет разбора (объём потоков/текста/CMap, дедлайн). Недекодируемые потоки и
 * показы текста НЕ бросают: страница получает decode_errors > 0 — вызывающая
 * сторона честно показывает unknown (ревью 474 №1, №4).
 */
export function extractPdfText(input: Buffer, limits: PdfParseLimits = {}): PdfText {
  // из worker_threads/structured clone буфер может прийти как Uint8Array:
  // заголовок и потоки читаются latin1-методом Buffer
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const b: ParseBudget = {
    limits: { ...DEFAULT_LIMITS, ...limits },
    totalStreamBytes: 0,
    textChars: 0,
    cmapEntries: 0,
    deadline: Date.now() + (limits.deadlineMs ?? DEFAULT_LIMITS.deadlineMs),
  };
  if (buf.length > b.limits.maxFileBytes) {
    throw new McpError("INVALID_ARGUMENT", `PDF слишком большой (${buf.length} байт, лимит ${b.limits.maxFileBytes})`);
  }
  const head = buf.subarray(0, 1024).toString("latin1");
  const version = head.match(/%PDF-(\d+\.\d+)/)?.[1] ?? null;
  if (!version) {
    throw new McpError("INVALID_ARGUMENT", "файл не является PDF: нет заголовка %PDF-");
  }
  const s = buf.toString("latin1");
  const objs = parseObjects(s, buf, b);
  const pageNums = collectPageNums(objs, b);
  if (pageNums.length === 0) {
    throw new McpError("INVALID_ARGUMENT", "файл не читается как PDF: страницы не найдены (файл повреждён, усечён или это не PDF)");
  }
  const fontCache = new Map<number, FontInfo>();
  const pages: PdfPageText[] = [];
  for (const [i, num] of pageNums.entries()) {
    tick(b);
    const obj = objs.get(num)!;
    const media = obj.dict.match(/\/MediaBox\s*\[\s*([^\]]*?)\s*\]/)?.[1];
    const mediaBox = media
      ? (media.split(/\s+/).slice(0, 4).map(Number) as [number, number, number, number])
      : null;
    const fonts = pageFonts(obj.dict, objs, fontCache, b);
    const pieces: string[] = [];
    let decodeErrors = 0;
    const fontsUsed = new Set<string>();
    for (const content of pageContentNums(obj.dict, objs, b)) {
      if (!content.ok) {
        // недекодируемый поток: сырые байты НЕ читаются как текст (ревью 474 №1)
        decodeErrors++;
        continue;
      }
      const data = content.data.toString("latin1");
      let current: FontInfo | null = null;
      const tok = CONTENT_TOK;
      tok.lastIndex = 0;
      let t: RegExpExecArray | null;
      let sinceTick = 0;
      while ((t = tok.exec(data)) !== null) {
        if (++sinceTick >= 1024) {
          tick(b);
          sinceTick = 0;
        }
        if (t[1]) {
          current = fonts.get(t[1]) ?? null;
          if (current) fontsUsed.add(current.base);
          continue;
        }
        const bytes = t[2] !== undefined ? literalBytes(t[2]) : t[4] !== undefined ? hexBytes(t[4]) : null;
        if (bytes === null) {
          // TJ-массив: элементы — литеральные И hex-строки — в порядке следования
          // (ревью 474 №4: hex-показ внутри массива больше не пропускается).
          // Байты добавляются БЕЗ spread с проверкой бюджета (ревью 479 №1/№4:
          // гигантский массив не упирается в лимит аргументов JS и не
          // материализуется до проверки). Ревизия 483 (ревью 482 №1): рост
          // ТЕКУЩЕГО накопителя ограничен до каждого наращивания — большой
          // показ не материализуется до отказа.
          const arrBytes: number[] = [];
          let sawString = false;
          for (const el of t[5]!.matchAll(/\(((?:[^()\\]|\\.)*)\)|<([0-9A-Fa-f\s]*)>/g)) {
            sawString = true;
            const part = el[1] !== undefined ? literalBytes(el[1]) : hexBytes(el[2]!);
            showRoom(b, arrBytes.length, part.length);
            for (const byte of part) arrBytes.push(byte);
          }
          if (!sawString) continue;
          const dec = decodeBytes(arrBytes, current, b);
          if (dec.text !== "") {
            addText(b, dec.text.length);
            pieces.push(dec.text);
          }
          if (dec.uncertain) decodeErrors++;
          continue;
        }
        if (bytes.length === 0) continue;
        // одиночный показ — тот же лимит аккумулятора до декодирования (ревью 482 №1)
        showRoom(b, 0, bytes.length);
        const dec = decodeBytes(bytes, current, b);
        if (dec.text !== "") {
          addText(b, dec.text.length);
          pieces.push(dec.text);
        }
        if (dec.uncertain) decodeErrors++;
      }
    }
    pages.push({
      page: i + 1,
      media_box: mediaBox && mediaBox.every((n) => Number.isFinite(n)) ? mediaBox : null,
      pieces,
      fonts_used: [...fontsUsed],
      decode_errors: decodeErrors,
    });
  }
  return { version, pages };
}

// ---------- жёсткий дедлайн: прерываемый исполнитель (этап 481, ревью 479 №1) ----------

/** Минимальный интерфейс исполнителя, нужный вызывающему коду (для инъекции тестов). */
export type PdfWorkerLike = {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  terminate(): Promise<number>;
};

/** Лимиты heap исполнителя: разбор не может расходовать память основного процесса без границ. */
const PDF_WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 } as const;

/** Точки инъекции тестов (этап 483, ревью 482 — исполнитель PDF): подмена
 * создания воркера — преждевременный exit, внешнее прерывание, отказ запуска
 * проверяются на изолированном слое. Продовый код поле не трогает. options
 * передаёт resourceLimits явно — тесты проверяют ограничение памяти разбора. */
export const pdfWorkerHooks: {
  createWorker: (
    task: { buf: Buffer; limits: PdfParseLimits },
    options: { resourceLimits: { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } },
  ) => PdfWorkerLike;
} = {
  createWorker: (task, options) =>
    new Worker(new URL("./pdf-worker.ts", import.meta.url), {
      workerData: task,
      ...options,
    }) as unknown as PdfWorkerLike,
};

/**
 * Число одновременно работающих исполнителей (этап 483, ревью 482): новый
 * исполнитель не запускается, пока предыдущий не завершён ПОДТВЕРЖДЁННО
 * (terminate дождался); очередь ожидания — FIFO. Сужается в тестах.
 */
export const pdfExecLimits = { maxConcurrent: 2 };
const execQueue: Array<() => void> = [];
let activeWorkers = 0;

async function acquireWorkerSlot(): Promise<void> {
  if (activeWorkers < pdfExecLimits.maxConcurrent) {
    activeWorkers++;
    return;
  }
  await new Promise<void>((wake) => execQueue.push(wake));
  activeWorkers++;
}

function releaseWorkerSlot(): void {
  activeWorkers--;
  execQueue.shift()?.();
}

/**
 * Разобрать PDF в отдельном потоке с ЖЁСТКИМ дедлайном: разбор содержит
 * синхронные inflate, поиск токена и внутренние циклы, которые не проверяют
 * таймер изнутри, поэтому при истечении дедлайна воркер завершается
 * (terminate, с ожиданием подтверждения) — вызывающий поток не блокируется
 * дольше лимита. Ревизия 483 (ревью 482, «Исполнитель PDF»):
 *  - невозможность запуска — отказ (не откат на синхронный разбор основного
 *    потока с мягким дедлайном);
 *  - преждевременный exit воркера без сообщения — отказ до внешнего дедлайна;
 *  - одновременные исполнители ограничены (pdfExecLimits.maxConcurrent), слот
 *    освобождается только после подтверждённого terminate;
 *  - память разбора ограничена resourceLimits воркера.
 */
export async function extractPdfTextInterruptible(buf: Buffer, limits: PdfParseLimits = {}): Promise<PdfText> {
  const deadlineMs = limits.deadlineMs ?? DEFAULT_LIMITS.deadlineMs;
  await acquireWorkerSlot();
  try {
    let worker: PdfWorkerLike;
    try {
      worker = pdfWorkerHooks.createWorker(
        { buf, limits: { ...limits, deadlineMs } },
        { resourceLimits: { ...PDF_WORKER_RESOURCE_LIMITS } },
      );
    } catch (e) {
      throw new McpError(
        "INTERNAL",
        `не удалось запустить исполнитель разбора PDF (worker_threads): ${(e as Error)?.message ?? String(e)}`,
      );
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<{ ok: true; pdf: PdfText } | { ok: false; errorMessage: string }>(
        (resolve, reject) => {
          // внешний жёсткий лимит с запасом: воркер обычно успевает сообщить
          // отказ по своему мягкому дедлайну; застрявший в inflate — завершается здесь
          timer = setTimeout(
            () => reject(new McpError("TIMEOUT", `разбор PDF превысил жёсткий дедлайн ${Math.round(deadlineMs / 100) / 10} с — исполнитель прерван`)),
            deadlineMs + 500,
          );
          worker.once("message", (msg: unknown) => resolve(msg as { ok: true; pdf: PdfText } | { ok: false; errorMessage: string }));
          worker.once("error", (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
          // exit без сообщения — не ждать внешнего дедлайна: отказ сразу
          worker.once("exit", (code: unknown) =>
            reject(new McpError("INTERNAL", `исполнитель разбора PDF завершился преждевременно (код выхода ${String(code)}), файл не разобран`)),
          );
        },
      );
      if (!result.ok) {
        throw new McpError("INVALID_ARGUMENT", result.errorMessage);
      }
      return result.pdf;
    } finally {
      clearTimeout(timer);
      // слот не освобождается, пока исполнитель не завершён подтверждённо
      await worker.terminate();
    }
  } finally {
    releaseWorkerSlot();
  }
}
