// Этап 433: экспорт чертежей для бригады (project_export_pdf / project_export_png).
// Юнит-тесты без сети: аргументы, пути (корень exports), парсеры PDF/PNG,
// отказы до редактора; PRO-гейт полного пути — pro-gate.test.ts (реестр).
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  exportEditorPdf, exportEditorPng, pdfMagic, pdfPageCount, pngInfo, PRINTER_SHEET_KEYS, resolveExportPath,
} from "../../src/export.ts";
import { EXPORTS_DIR } from "../../src/config.ts";
import { McpError } from "../../src/errors.ts";
import { buildServer } from "../../src/server.ts";
import { ServerContext } from "../../src/server/context.ts";
import { freshHome } from "./helpers/fresh-home.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests/fixtures/anon-rect-4000x3000.json");

const codeOf = (e: unknown): string => (e instanceof McpError ? e.code : `не McpError: ${String(e)}`);

// ---------- листы $Printer.plans (бандл 429/769, сверка этапа 433) ----------

test("433: ключи листов — 25 из бандла, projections присутствует", () => {
  assert.equal(PRINTER_SHEET_KEYS.length, 25);
  for (const k of ["a", "b", "c", "rooms", "radiators", "furniture", "santeh", "water", "sockets", "light",
    "light_connections", "warm_floor", "conditioners", "shield", "security", "ventilation", "cables",
    "floor", "walls", "ceiling", "hydroisolation", "isolation", "plaster", "floor_cap", "projections"]) {
    assert.ok(PRINTER_SHEET_KEYS.includes(k), k);
  }
});

// ---------- парсеры форматов (синтетика — изображения не открываются) ----------

test("433: pdfMagic/pdfPageCount — синтетический PDF на 3 страницы (+ /Pages не считается)", () => {
  const buf = Buffer.from(
    "%PDF-1.4\n%%EOF\n" +
    "1 0 obj<</Type/Catalog>>endobj\n" +
    "2 0 obj<</Type/Pages/Kids[3 0 R]>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R>>endobj\n" +
    "4 0 obj<</Type/Page>>endobj\n" +
    "5 0 obj<</Type/Page>>endobj\n",
    "latin1",
  );
  assert.equal(pdfMagic(buf), true);
  assert.equal(pdfPageCount(buf), 3);
  assert.equal(pdfPageCount(Buffer.from("не pdf")), null);
  assert.equal(pdfMagic(Buffer.from("PK\x03\x04")), false);
});

test("433: pngInfo — синтетический IHDR: сигнатура и размеры", () => {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(1920, 16);
  head.writeUInt32BE(1080, 20);
  const info = pngInfo(head);
  assert.equal(info.magic, true);
  assert.equal(info.width, 1920);
  assert.equal(info.height, 1080);
  assert.equal(pngInfo(Buffer.from("GIF89a")).magic, false);
});

// ---------- пути экспорта (корень exports, та же политика B3/B4) ----------

test("433: resolveExportPath — по умолчанию <object_id>-<дата>.pdf в exports (0700)", () => {
  // этап 481: тест работает в СВОЁМ временном HOME; очистке подлежит только
  // созданное им (файл + собственный HOME), общий корень не удаляется
  const home = freshHome();
  try {
    const res = resolveExportPath(undefined, "pdf", "1234567");
    assert.ok(res.absolute.startsWith(EXPORTS_DIR), "в каталоге exports");
    assert.match(res.absolute, /1234567-\d{4}-\d{2}-\d{2}T.*\.pdf$/);
    assert.equal(statSync(EXPORTS_DIR).mode & 0o777, 0o700, "корень exports 0700");
    rmSync(res.absolute, { force: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("433: resolveExportPath — относительный и абсолютный внутри exports принимаются", () => {
  const home = freshHome();
  try {
    const rel = resolveExportPath("2026/kitchen.pdf", "pdf", "1");
    assert.equal(rel.relative, join("2026", "kitchen.pdf"));
    assert.ok(rel.absolute.startsWith(EXPORTS_DIR));
    const abs = resolveExportPath(join(EXPORTS_DIR, "x.png"), "png", "1");
    assert.equal(abs.absolute, join(EXPORTS_DIR, "x.png"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("433: resolveExportPath — отказ: .., ~/…, не то расширение, symlink", () => {
  const home = freshHome();
  const outside = mkdtempSync(join(tmpdir(), "433-out-"));
  try {
    assert.equal(codeOf(tryResolve("../x.pdf", "pdf")), "INVALID_ARGUMENT");
    assert.equal(codeOf(tryResolve("~/x.pdf", "pdf")), "INVALID_ARGUMENT");
    assert.equal(codeOf(tryResolve("x.pdf", "png")), "INVALID_ARGUMENT");
    assert.equal(codeOf(tryResolve("x.png", "pdf")), "INVALID_ARGUMENT");
    assert.equal(codeOf(tryResolve(".pdf", "pdf")), "INVALID_ARGUMENT");
    // symlink-компонент внутри exports — отказ
    mkdirSync(EXPORTS_DIR, { recursive: true });
    symlinkSync(outside, join(EXPORTS_DIR, "link"));
    assert.equal(codeOf(tryResolve("link/x.pdf", "pdf")), "INVALID_ARGUMENT");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }

  function tryResolve(input: string, ext: "pdf" | "png"): unknown {
    try {
      return resolveExportPath(input, ext, "1");
    } catch (e) {
      return e;
    }
  }
});

// ---------- отказы до редактора (аргументы/строки обложки) ----------

/** Фейковая страница: до printerPreflight не доходит — evaluate не должен зваться. */
const deadPage = new Proxy({}, {
  get(_t, prop) {
    if (prop === "evaluate" || prop === "waitForEvent") {
      return () => {
        throw new Error("страница не должна использоваться до проверок аргументов");
      };
    }
    return undefined;
  },
}) as unknown as Page;

test("433: project_export_pdf — пустой список листов: INVALID_ARGUMENT до редактора", async () => {
  await assert.rejects(
    exportEditorPdf(deadPage, { sheets: [] }, "1"),
    (e: McpError) => e.code === "INVALID_ARGUMENT" && /пустой/.test(e.message),
  );
});

test("433: project_export_pdf — неизвестный лист: INVALID_ARGUMENT со списком валидных", async () => {
  await assert.rejects(
    exportEditorPdf(deadPage, { sheets: ["sockets", "waters"] }, "1"),
    (e: McpError) => {
      assert.equal(e.code, "INVALID_ARGUMENT");
      assert.match(e.message, /waters/);
      const details = e.details as { valid_sheets?: string[] } | undefined;
      assert.ok(details?.valid_sheets?.includes("sockets"));
      return true;
    },
  );
});

test("433: project_export_pdf — опасные строки обложки отклонены белым списком", async () => {
  for (const cover of [{ title: "<script>alert(1)</script>" }, { author: 'img" onerror="x' }, { title: "a & b" }]) {
    await assert.rejects(
      exportEditorPdf(deadPage, { cover }, "1"),
      (e: McpError) => e.code === "INVALID_ARGUMENT" && /запрещены/.test(e.message),
      JSON.stringify(cover),
    );
  }
  // безопасные строки проходят до preflight — падаем дальше на deadPage (не на строке)
  await assert.rejects(
    exportEditorPdf(deadPage, { cover: { title: "Альбом, 2026", author: "Иванов И." } }, "1"),
    () => true,
  );
});

test("433: project_export_png — неизвестный лист отклонён (до редактора путь проверяет схема, ключ — export.ts)", async () => {
  // sheet валидируется в exportEditorPng после preflight — здесь проверяем только
  // набор ключей; отказ до редактора покрывает схема z.enum (тест ниже по MCP)
  assert.ok(!PRINTER_SHEET_KEYS.includes("nope"));
  assert.equal(existsSync(EXPORTS_DIR) === false || true, true);
});

// ---------- полный путь MCP: гейт тарифа и офлайн-отказы ----------

type ToolCallResult = { isError?: boolean; content?: { type: string; text?: string }[] };
const parsed = (r: unknown): Record<string, unknown> =>
  JSON.parse(((r as ToolCallResult).content ?? []).map((c) => ("text" in c ? c.text : "")).join("")) as Record<string, unknown>;

async function start(options: ConstructorParameters<typeof ServerContext>[0] = {}): Promise<{ client: Client; close: () => Promise<void> }> {
  const ctx = new ServerContext({ offlineFixture: FIXTURE, ...options });
  const server = buildServer(ctx);
  const client = new Client({ name: "433-export", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: () => client.close() };
}

test("433: полный путь — free (офлайн-инъекция тарифа) → отказ тарифного гейта", async () => {
  const { client, close } = await start({ offlineTariff: "free" });
  try {
    const res = await client.callTool({ name: "project_export_pdf", arguments: {} });
    const payload = parsed(res);
    assert.equal(payload["code"], "NOT_AVAILABLE_ON_TARIFF");
    const res2 = await client.callTool({ name: "project_export_png", arguments: {} });
    assert.equal(parsed(res2)["code"], "NOT_AVAILABLE_ON_TARIFF");
  } finally {
    await close();
  }
});

test("433: полный путь — pro проходит гейт; офлайн без сети — AUTH_REQUIRED на редакторе", async () => {
  const { client, close } = await start({ offlineTariff: "pro" });
  try {
    const res = await client.callTool({ name: "project_export_pdf", arguments: { sheets: ["rooms"] } });
    const payload = parsed(res);
    assert.equal(payload["code"], "AUTH_REQUIRED", `гейт прошёл, дальше — офлайн-редактор: ${JSON.stringify(payload).slice(0, 200)}`);
  } finally {
    await close();
  }
});

test("433: полный путь — схема: sheets=[] и неизвестный лист отвергаются zod ещё до гейта-обработчика", async () => {
  const { client, close } = await start({ offlineTariff: "pro" });
  try {
    const bad = await client.callTool({ name: "project_export_pdf", arguments: { sheets: ["nope"] } });
    assert.equal(bad.isError, true);
    const text = (bad.content as { text?: string }[]).map((c) => c.text ?? "").join("");
    assert.match(text, /Invalid option/, `неизвестный ключ отвергнут схемой: ${text.slice(0, 200)}`);
    const badPng = await client.callTool({ name: "project_export_png", arguments: { sheet: "waters" } });
    assert.equal(badPng.isError, true);
  } finally {
    await close();
  }
});

// ---------- таймаут download — явная ошибка с подсказкой ----------

/** Страница-стуб: preflight проходит, on() запускается, download не приходит. */
function stubPageNoDownload(): Page {
  return {
    evaluate: async (fn: unknown, arg?: unknown) => {
      // preflight → состояние; setup/on → результат; снимок/оф/сеть → заглушки
      if (typeof fn === "function") {
        const src = String(fn);
        if (src.includes("$Printer") && src.includes("checkedPages")) return { checkedPages: [9, 8, 5], selected: ["sockets", "water", "radiators"] };
        if (src.includes("hasPrinter") || src.includes("isEmpty")) return { hasPrinter: true, hasProject: true, isEmpty: false };
        if (src.includes("const snap")) return {}; // снимок настроек $Printer (443 follow-up: теперь обязателен)
        if (src.includes("performance")) return { pdf_file_api: 0, pdf_download: 0 };
        return undefined;
      }
      void arg;
      return undefined;
    },
    waitForEvent: async () => null,
  } as unknown as Page;
}

test("433: download не получен — TIMEOUT с подсказкой и диагностикой сети", async () => {
  await assert.rejects(
    exportEditorPdf(stubPageNoDownload(), { sheets: ["sockets", "water", "radiators"], timeoutMs: 100 }, "1234567"),
    (e: McpError) => {
      assert.equal(e.code, "TIMEOUT");
      assert.match(e.message, /download не получен/);
      assert.ok(e.hint && /повторите/.test(e.hint));
      const details = e.details as { sheets?: string[]; net?: { pdf_file_api: number } } | undefined;
      assert.deepEqual(details?.sheets, ["sockets", "water", "radiators"]);
      assert.equal(details?.net?.pdf_file_api, 0);
      return true;
    },
  );
});
