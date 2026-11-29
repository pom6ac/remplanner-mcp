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
// remplanner (jsPDF) и в синтетических фикстурах тестов. Всё прочее — откат
// к latin1/ошибке «не читается», без молчаливой лжи.
import { inflateRawSync, inflateSync } from "node:zlib";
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
};

export type PdfText = {
  /** Версия из заголовка (%PDF-1.4 → "1.4"). */
  version: string;
  pages: PdfPageText[];
};

type PdfObj = { dict: string; stream: Buffer | null };

/** Максимум на файл PDF в памяти парсера (альбом ~0.5 МБ, запас ×100). */
const MAX_PDF_BYTES = 50 * 1024 * 1024;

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
  /** Код → текст; ключи > 255 означают двухбайтовые коды. */
  cmap: Map<number, string> | null;
  /** Часть ключей cmap выше 255 (двухбайтовые коды глифов). */
  twoByte: boolean;
};

function parseCmap(text: string): Map<number, string> {
  const map = new Map<number, string>();
  const utf16 = (hex: string): string => {
    let out = "";
    const h = hex.replace(/[^0-9A-Fa-f]/g, "");
    for (let i = 0; i + 3 < h.length; i += 4) out += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    return out;
  };
  for (const b of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of b[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(p[1]!, 16), utf16(p[2]!));
  }
  for (const b of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const p of b[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = parseInt(p[1]!, 16);
      const hi = parseInt(p[2]!, 16);
      if (hi < lo || hi - lo > 65535) continue;
      const base = parseInt(p[3]!, 16);
      for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + c - lo));
    }
    for (const p of b[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      const lo = parseInt(p[1]!, 16);
      const dsts = [...p[3]!.matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => utf16(x[1]!));
      dsts.forEach((dst, i) => map.set(lo + i, dst));
    }
  }
  return map;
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

function fontInfo(num: number, objs: Map<number, PdfObj>): FontInfo {
  const obj = objs.get(num);
  if (!obj) return { base: "?", cmap: null, twoByte: false };
  const base = obj.dict.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1] ?? "?";
  const toU = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R\b/);
  if (!toU) return { base, cmap: null, twoByte: false };
  const src = objs.get(Number(toU[1]));
  if (!src?.stream) return { base, cmap: null, twoByte: false };
  const cmap = parseCmap(streamText(src));
  let twoByte = false;
  for (const key of cmap.keys()) if (key > 0xff) { twoByte = true; break; }
  return { base, cmap, twoByte };
}

/** Данные потока, распакованные по /Filter (FlateDecode), иначе как есть. */
function streamBuf(obj: PdfObj): Buffer {
  const buf = obj.stream ?? Buffer.alloc(0);
  const filter = obj.dict.match(/\/Filter\s*\/?(\w+)/)?.[1];
  if (filter === "FlateDecode") {
    for (const fn of [inflateSync, inflateRawSync]) {
      try {
        return fn(buf);
      } catch {
        // следующий вариант / как есть
      }
    }
  }
  return buf;
}

function streamText(obj: PdfObj): string {
  return streamBuf(obj).toString("latin1");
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
 * содержимого).
 */
function parseObjects(s: string, buf: Buffer): Map<number, PdfObj> {
  const objs = new Map<number, PdfObj>();
  const re = /(\d+)\s+\d+\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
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
function collectPageNums(objs: Map<number, PdfObj>): number[] {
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
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      root = Number(obj.dict.match(/\/Pages\s+(\d+)\s+0\s+R\b/)?.[1] ?? NaN);
      if (Number.isNaN(root)) root = null;
      break;
    }
  }
  if (root !== null) walk(root);
  if (pages.length === 0) {
    // откат: все объекты-страницы по порядку номеров (плоское дерево jsPDF)
    for (const [num, obj] of [...objs.entries()].sort((a, b) => a[0] - b[0])) {
      if (/\/Type\s*\/Page\b/.test(obj.dict)) pages.push(num);
    }
  }
  return pages;
}

const CONTENT_TOK =
  /\/(\w+)\s+[-\d.]+\s+Tf\b|\(((?:[^()\\]|\\.)*)\)\s*(Tj|')\b|<([0-9A-Fa-f\s]*)>\s*Tj\b|\[([\s\S]*?)\]\s*TJ\b/g;

function decodeBytes(bytes: number[], font: FontInfo | null): string {
  if (!font || !font.cmap) return bytes.map((b) => String.fromCharCode(b)).join("");
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b1 = bytes[i]!;
    if (font.twoByte && i + 1 < bytes.length) {
      const mapped = font.cmap.get((b1 << 8) | bytes[i + 1]!);
      if (mapped !== undefined) {
        out += mapped;
        i++;
        continue;
      }
    }
    out += font.cmap.get(b1) ?? (b1 >= 32 && b1 < 127 ? String.fromCharCode(b1) : "\uFFFD");
  }
  return out;
}

function pageFonts(pageDict: string, objs: Map<number, PdfObj>): Map<string, FontInfo> {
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
    if (m[1]) fonts.set(m[1], fontInfo(Number(m[2]), objs));
    else if (m[3]) {
      const start = fontBlock.indexOf("<<", m.index);
      const end = dictEnd(fontBlock, start);
      if (end !== -1) {
        const inline = fontBlock.slice(start, end + 2);
        const base = inline.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1] ?? "?";
        fonts.set(m[3], { base, cmap: null, twoByte: false });
      }
    }
  }
  return fonts;
}

function pageContentNums(pageDict: string, objs: Map<number, PdfObj>): Buffer[] {
  const key = pageDict.search(/\/Contents\b/);
  if (key === -1) return [];
  const rest = pageDict.slice(key);
  const ref = rest.match(/\/Contents\s+(\d+)\s+0\s+R\b/);
  if (ref) {
    const obj = objs.get(Number(ref[1]));
    return obj?.stream ? [streamBuf(obj)] : [];
  }
  const arr = rest.match(/\/Contents\s*\[([^\]]*)\]/);
  if (!arr) return [];
  const out: Buffer[] = [];
  for (const num of objectRefs(arr[1]!)) {
    const obj = objs.get(num);
    if (obj?.stream) out.push(streamBuf(obj));
  }
  return out;
}

/**
 * Извлечь текст страниц. Бросает McpError("INVALID_ARGUMENT"), если это не PDF
 * (нет заголовка) или страницы не найдены (файл повреждён/усечён).
 */
export function extractPdfText(buf: Buffer): PdfText {
  if (buf.length > MAX_PDF_BYTES) {
    throw new McpError("INVALID_ARGUMENT", `PDF слишком большой (${buf.length} байт, лимит ${MAX_PDF_BYTES})`);
  }
  const head = buf.subarray(0, 1024).toString("latin1");
  const version = head.match(/%PDF-(\d+\.\d+)/)?.[1] ?? null;
  if (!version) {
    throw new McpError("INVALID_ARGUMENT", "файл не является PDF: нет заголовка %PDF-");
  }
  const s = buf.toString("latin1");
  const objs = parseObjects(s, buf);
  const pageNums = collectPageNums(objs);
  if (pageNums.length === 0) {
    throw new McpError("INVALID_ARGUMENT", "файл не читается как PDF: страницы не найдены (файл повреждён, усечён или это не PDF)");
  }
  const pages: PdfPageText[] = [];
  for (const [i, num] of pageNums.entries()) {
    const obj = objs.get(num)!;
    const media = obj.dict.match(/\/MediaBox\s*\[\s*([^\]]*?)\s*\]/)?.[1];
    const mediaBox = media
      ? (media.split(/\s+/).slice(0, 4).map(Number) as [number, number, number, number])
      : null;
    const fonts = pageFonts(obj.dict, objs);
    const pieces: string[] = [];
    const fontsUsed = new Set<string>();
    for (const content of pageContentNums(obj.dict, objs)) {
      const data = content.toString("latin1");
      let current: FontInfo | null = null;
      const tok = CONTENT_TOK;
      tok.lastIndex = 0;
      let t: RegExpExecArray | null;
      while ((t = tok.exec(data)) !== null) {
        if (t[1]) {
          current = fonts.get(t[1]) ?? null;
          if (current) fontsUsed.add(current.base);
          continue;
        }
        const bytes = t[2] !== undefined ? literalBytes(t[2]) : t[4] !== undefined ? hexBytes(t[4]) : null;
        if (bytes === null) {
          // TJ-массив: склеить литеральные строки массива
          const joined = [...t[5]!.matchAll(/\(((?:[^()\\]|\\.)*)\)/g)].map((x) => x[1]!).join("");
          if (joined === "") continue;
          pieces.push(decodeBytes(literalBytes(joined), current));
          continue;
        }
        if (bytes.length === 0) continue;
        pieces.push(decodeBytes(bytes, current));
      }
    }
    pages.push({
      page: i + 1,
      media_box: mediaBox && mediaBox.every((n) => Number.isFinite(n)) ? mediaBox : null,
      pieces,
      fonts_used: [...fontsUsed],
    });
  }
  return { version, pages };
}
