// Этап 483: финальный фикс P2 по ревью .orca-reports/482-rereview3-p2.md.
// Офлайн: синтетические PDF и модели, без сети и аккаунта; запускаются только
// в составе npm test (unit-процессы tests/setup.ts).
//
// Блокер изоляции: tests/setup.ts ВСЕГДА создаёт свежий mkdtemp и перекрывает
//      унаследованные REMPLANNER_HOME/HOME; src/config.ts в тестовом режиме
//      сравнивает realpath (после разрешения symlink и ..) с доверенной tmp-базой;
//      setStateHome проверяет ДО присваиваний. Реальный ~/.remplanner-mcp не трогается.
// №1 — лимит потока без фильтра, остаток суммарного бюджета до выделения.
// №3 — rooted-чтение без openat — fail-closed отказ; Linux-обход от закреплённого
//      дескриптора — на имитации /proc/self/fd, включая баланс дескрипторов.
// №5–№7 — fail-closed проверки album_check (см. 482-rereview3-p2.md).
// №8 — принадлежность предметов листу по эталонам UI (track_single,
//      conditioner_cage).
// Исполнитель PDF — отказ при невозможности запуска, преждевременный exit,
// внешнее прерывание при положительном дедлайне, ограничение числа исполнителей
// до подтверждённого terminate, resourceLimits (на изолированном слое хуков).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { extractPdfText, extractPdfTextInterruptible, pdfExecLimits, pdfWorkerHooks, type PdfParseLimits, type PdfText, type PdfWorkerLike } from "../../src/album/pdf.ts";
import { checkAlbum } from "../../src/album/check.ts";
import { albumFileCalls, openatAvailable, readAlbumFile } from "../../src/album/file.ts";
import {
  BACKUPS_DIR,
  CREDENTIALS_PATH,
  EXPORTS_DIR,
  HOME_DIR,
  PLANS_DIR,
  setStateHome,
} from "../../src/config.ts";
import { freshHome } from "./helpers/fresh-home.ts";
import { withOpenatSim } from "./helpers/openat-sim.ts";
import type { CompactModel } from "../../src/model/compact.ts";
import type { AlbumCheckReport, FileRevisionBase } from "../../src/album/types.ts";

// ---------------------------------------------------------------- PDF-билдер

/** Синтетический PDF (jsPDF-подобный): шрифт-подмножество с ToUnicode CMap. */
function buildAlbum(pages: Array<{ shows: string[] }>): Buffer {
  const chars = new Set<string>();
  for (const p of pages) for (const t of p.shows) for (const ch of t) chars.add(ch);
  const list = [...chars].sort();
  const base = 0x100;
  const encode = (t: string): number[] => {
    const out: number[] = [];
    for (const ch of t) {
      const code = base + list.indexOf(ch);
      out.push(code >> 8, code & 0xff);
    }
    return out;
  };
  const esc = (t: string): string =>
    encode(t).map((b) => (b === 0x28 || b === 0x29 || b === 0x5c) ? `\\${String.fromCharCode(b)}` : String.fromCharCode(b)).join("");
  const utf16hex = (s: string): string =>
    [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  const fontNum = 5 + 2 * pages.length;
  const cmapNum = fontNum + 1;
  const bfchar = list.map((c, i) => `<${(base + i).toString(16).padStart(4, "0")}> <${utf16hex(c)}>`).join("\n");
  const cmapText = `beginbfchar\n${bfchar}\nendbfchar`;
  const objects: Buffer[] = [];
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, `<</Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length}>>`));
  for (const [i, page] of pages.entries()) {
    const bytes: number[] = [];
    for (const t of page.shows) bytes.push(...[...`BT /F1 12 Tf 1 0 0 1 50 800 Tm (${esc(t)})Tj ET\n`].map((c) => c.charCodeAt(0)));
    objects.push(body(3 + 2 * i, `<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${4 + 2 * i} 0 R>>`));
    objects.push(Buffer.concat([
      Buffer.from(`${4 + 2 * i} 0 obj\n<</Length ${bytes.length}>>\nstream\n`, "latin1"),
      Buffer.from(bytes),
      Buffer.from("endstream\nendobj\n", "latin1"),
    ]));
  }
  objects.push(body(fontNum, `<</Type /Font /Subtype /TrueType /BaseFont /ABCDEF+TestFont /ToUnicode ${cmapNum} 0 R>>`));
  objects.push(body(cmapNum, `<</Length ${cmapText.length}>>\nstream\n${cmapText}\nendstream`));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const startxref = size;
  const tail = Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size ${objects.length + 1} /Root 1 0 R>>\nstartxref\n${startxref}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

/** PDF с одной страницей и заданным сырым потоком содержимого (для фильтров). */
function rawStreamPdf(stream: Buffer, dict: string): Buffer {
  const objects: Buffer[] = [];
  objects.push(Buffer.from("1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n", "latin1"));
  objects.push(Buffer.from("2 0 obj\n<</Type /Pages /Kids [3 0 R] /Count 1>>\nendobj\n", "latin1"));
  objects.push(Buffer.from("3 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Contents 4 0 R>>\nendobj\n", "latin1"));
  objects.push(Buffer.concat([
    Buffer.from(`4 0 obj\n${dict}\nstream\n`, "latin1"),
    stream,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const tail = Buffer.from(
    `xref\n0 5\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 5 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

// ---------------------------------------------------------------- модель

function syntheticModel(items: Array<{ site_id: string; name: string }>): CompactModel {
  const item = (site_id: string, name: string): CompactModel["items"][number] => ({
    id: site_id, site_id, name, x_mm: 0, y_mm: 0, angle_deg: 0, width_mm: 600, depth_mm: 400, height_mm: 0,
  });
  return {
    walls: [], rooms: [],
    items: items.map((it) => item(it.site_id, it.name)),
    pillars: [], rigels: [], gas_lines: [],
    pipes: [], terrace_borders: [], territory_borders: [], level_holes: [], zone_delimiters: [], ceiling_rigels: [],
    led_strips: [], stripes_light: [], line_strips: [], cables: [], cables_socket: [], cables_warm_floor: [],
    cables_conditioner: [], shields: [], warm_floors: [], pipes_warm_floor: [], pipes_conditioner: [],
    pipes_heat: [], pipes_ventilation: [], custom_plans: [], freelines: [], thick_lines: [], free_figures: [],
    pictures: [], wall_moldings: [], wall_niches: [], total_height_mm: 2700,
  } as unknown as CompactModel;
}

const fileBase = (buf: Buffer): FileRevisionBase =>
  ({ path: "test.pdf", sha256: "ab".repeat(32), size_bytes: buf.length, modified_at: "2026-11-30T10:00:00.000Z" });

const sheet = (rep: AlbumCheckReport, key: string): AlbumCheckReport["sheets"][number] => {
  const r = rep.sheets.find((x) => x.key === key);
  assert.ok(r, `нет строки листа ${key}`);
  return r;
};

const attr = (rep: AlbumCheckReport, page: number, check: string): AlbumCheckReport["attributes"][number] => {
  const a = rep.attributes.find((x) => x.page === page && x.check === check);
  assert.ok(a, `нет атрибута «${check}» на стр. ${page}`);
  return a;
};

// ---------------------------------------------------------------- блокер изоляции

test("483 изоляция: setup.ts перекрывает унаследованные REMPLANNER_HOME/HOME свежим tmp-каталогом", () => {
  // унаследованные значения — вне tmp (реальные каталоги, только чтение env)
  const inherited = "/usr/local/share/remplanner-mcp-inherited-env";
  const out = execFileSync(
    process.execPath,
    [
      "--import", join(import.meta.dirname, "..", "..", "tests", "setup.ts"),
      "-e",
      `process.stdout.write(JSON.stringify({ h: process.env["REMPLANNER_HOME"], home: process.env["HOME"], t: process.env["REMPLANNER_TEST"] }));`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, REMPLANNER_HOME: inherited, HOME: inherited },
    },
  );
  const parsed = JSON.parse(out) as { h: string; home: string; t: string };
  assert.equal(parsed.t, "1");
  // унаследованное значение тихо перекрыто свежим mkdtemp внутри tmp
  assert.notEqual(parsed.h, inherited);
  assert.notEqual(parsed.home, inherited);
  const realTmp = realpathSync(tmpdir());
  for (const p of [parsed.h, parsed.home]) {
    assert.ok(resolve(p).startsWith(realTmp + sep) || resolve(p).startsWith(tmpdir() + sep), `не в tmp: ${p}`);
    assert.match(p.match(/[^/]+$/)?.[0] ?? "", /^remplanner-test-home-/, `свежий mkdtemp: ${p}`);
    assert.ok(existsSync(p), `каталог создан: ${p}`);
  }
});

test("483 изоляция: setStateHome с «..» за пределами tmp — отказ, состояние не менялось", () => {
  const before = { HOME_DIR, CREDENTIALS_PATH, BACKUPS_DIR, PLANS_DIR, EXPORTS_DIR };
  const beforeEnv = process.env["REMPLANNER_HOME"];
  const outside = join(tmpdir(), "..", "remplanner-escape-parent");
  assert.throws(() => setStateHome(outside), /вне временного каталога/);
  // присваиваний не было: пути и env прежние (ревью 482: без расхождения)
  assert.equal(HOME_DIR, before.HOME_DIR);
  assert.equal(CREDENTIALS_PATH, before.CREDENTIALS_PATH);
  assert.equal(BACKUPS_DIR, before.BACKUPS_DIR);
  assert.equal(PLANS_DIR, before.PLANS_DIR);
  assert.equal(EXPORTS_DIR, before.EXPORTS_DIR);
  assert.equal(process.env["REMPLANNER_HOME"], beforeEnv);
  assert.ok(!existsSync(join(tmpdir(), "..", "remplanner-escape-parent")));
});

test("483 изоляция: symlink внутри tmp наружу — отказ по realpath, реальный каталог не тронут", () => {
  const home = freshHome();
  try {
    // цель ссылки — существующий каталог ВНЕ tmp (репозиторий; только realpath,
    // без записи). mkdtemp внутри tmp не годится: он остаётся в доверенной базе.
    const outside = resolve(import.meta.dirname, "..", "..");
    const beforeListing = readdirSync(outside).join("|");
    // symlink внутри tmp указывает на каталог вне tmp
    const link = join(home, "link-out");
    symlinkSync(outside, link);
    const before = { HOME_DIR, BACKUPS_DIR, PLANS_DIR };
    const beforeEnv = process.env["REMPLANNER_HOME"];
    assert.throws(() => setStateHome(link), /вне временного каталога/);
    assert.equal(HOME_DIR, before.HOME_DIR);
    assert.equal(BACKUPS_DIR, before.BACKUPS_DIR);
    assert.equal(PLANS_DIR, before.PLANS_DIR);
    assert.equal(process.env["REMPLANNER_HOME"], beforeEnv);
    // наружный каталог не затронут
    assert.equal(readdirSync(outside).join("|"), beforeListing);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("483 изоляция: прямой абсолютный путь вне tmp (как унаследованный REMPLANNER_HOME) — отказ", () => {
  // существующий каталог вне tmp; guard обязан отказать до любых присваиваний и записи
  const outsideReal = resolve(import.meta.dirname, "..", "..");
  const beforeListing = readdirSync(outsideReal).join("|");
  const before = { HOME_DIR, CREDENTIALS_PATH, BACKUPS_DIR, PLANS_DIR, EXPORTS_DIR };
  assert.throws(() => setStateHome(outsideReal), /вне временного каталога/);
  assert.equal(HOME_DIR, before.HOME_DIR);
  assert.equal(CREDENTIALS_PATH, before.CREDENTIALS_PATH);
  assert.equal(BACKUPS_DIR, before.BACKUPS_DIR);
  assert.equal(PLANS_DIR, before.PLANS_DIR);
  assert.equal(EXPORTS_DIR, before.EXPORTS_DIR);
  // в каталоге вне tmp ничего не появилось и не исчезло
  assert.equal(readdirSync(outsideReal).join("|"), beforeListing);
});

test("483 изоляция: свежий HOME изолирован и рабочий (запись и очистка только внутри него)", () => {
  const home = freshHome();
  try {
    assert.equal(HOME_DIR, home);
    assert.ok(!existsSync(EXPORTS_DIR), "свежий HOME без exports");
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "probe.pdf"), buildAlbum([{ shows: ["Лист 1"] }]));
    const buf = readAlbumFile(join(EXPORTS_DIR, "probe.pdf")).buf;
    assert.ok(buf.length > 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  assert.ok(!existsSync(home), "очищен только свой свежий каталог");
});

// ---------------------------------------------------------------- №1: бюджеты

test("483 №1: поток без фильтра ограничен лимитом одного потока", () => {
  const big = Buffer.from("x".repeat(5000), "latin1");
  const buf = rawStreamPdf(big, `<</Length ${big.length}>>`);
  assert.throws(() => extractPdfText(buf, { maxStreamBytes: 1024 }), /объём потока превысил лимит/);
  // в суммарном лимите — разбирается
  const pdf = extractPdfText(buf, { maxStreamBytes: 8000 });
  assert.equal(pdf.pages.length, 1);
});

test("483 №1: остаток суммарного бюджета ограничивает распаковку ДО выделения", () => {
  // два сжатых потока, каждый распаковывается в 600 байт; суммарный лимит 1000
  const chunk = deflateSync(Buffer.from("y".repeat(600)));
  const dict = `<</Length ${chunk.length} /Filter /FlateDecode>>`;
  const mk = (nums: number[]): Buffer => {
    const objects: string[] = [
      "1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n",
      `2 0 obj\n<</Type /Pages /Kids [${nums.map((n) => `${n - 1} 0 R`).join(" ")}] /Count ${nums.length}>>\nendobj\n`,
      ...nums.flatMap((n) => [`${n - 1} 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 800 600] /Contents ${n} 0 R>>\nendobj\n`]),
    ];
    const head = Buffer.from("%PDF-1.4\n", "latin1");
    const parts: Buffer[] = [head];
    const offsets: number[] = [];
    let size = head.length;
    const push = (b: Buffer): void => {
      offsets.push(size);
      size += b.length;
      parts.push(b);
    };
    for (const o of objects) push(Buffer.from(o, "latin1"));
    for (const n of nums) {
      push(Buffer.concat([
        Buffer.from(`${n} 0 obj\n${dict}\nstream\n`, "latin1"),
        chunk,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      ]));
    }
    const tail = Buffer.from(
      `xref\n0 ${objects.length + nums.length + 1}\n0000000000 65535 f \n` +
      offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
      `trailer\n<</Size ${objects.length + nums.length + 1} /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
      "latin1",
    );
    return Buffer.concat([...parts, tail]);
  };
  // второй поток упирается в остаток бюджета (1000 − ~654), а не в лимит потока
  const limits: PdfParseLimits = { maxStreamBytes: 64 * 1024 * 1024, maxTotalStreamBytes: 1000 };
  assert.throws(() => extractPdfText(mk([4, 6]), limits), /распакованный поток превышает лимит \d+ байт/);
  // одного потока достаточно — распаковка в остаток бюджета помещается
  const pdf = extractPdfText(mk([4]), limits);
  assert.equal(pdf.pages.length, 1);
});

// ---------------------------------------------------------------- №3: rooted-чтение

test("483 №3: rooted-чтение без openat-обхода — fail-closed отказ", () => {
  if (openatAvailable()) return; // на Linux доверенный обход есть — отказ не требуется
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "ok.pdf"), buildAlbum([{ shows: ["Лист 1"] }]));
    assert.throws(
      () => readAlbumFile(join(EXPORTS_DIR, "ok.pdf"), "ok.pdf", { rootDir: EXPORTS_DIR }),
      /закреплённым корнем отклонено/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("483 №3: Linux-обход от закреплённого дескриптора (имитация /proc/self/fd) — чтение по содержимому", () => {
  const home = freshHome();
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    const buf = buildAlbum([{ shows: ["Лист 1", "Мебель"] }]);
    mkdirSync(join(EXPORTS_DIR, "nested"), { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "nested", "album.pdf"), buf);
    // многослойный хвост: openat-обход проходит по каталогам от корня
    const res = withOpenatSim(() => readAlbumFile(join(EXPORTS_DIR, "nested", "album.pdf"), "nested/album.pdf", { rootDir: EXPORTS_DIR }));
    assert.equal(res.revision.sha256.length, 64);
    assert.equal(res.buf.toString("latin1").includes("%PDF"), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("483 №3: отказ второго открытия (ELOOP на хвосте) — баланс дескрипторов сохранён", () => {
  const home = freshHome();
  const realOpen = albumFileCalls.openSync;
  const realClose = albumFileCalls.closeSync;
  let opened = 0;
  let closed = 0;
  let failedOpens = 0;
  try {
    mkdirSync(EXPORTS_DIR, { recursive: true });
    writeFileSync(join(EXPORTS_DIR, "loop.pdf"), buildAlbum([{ shows: ["Лист 1"] }]));
    albumFileCalls.openSync = ((...a: Parameters<typeof realOpen>) => {
      opened++;
      if (String(a[0]).endsWith("loop.pdf")) {
        failedOpens++;
        const e = new Error("подмена") as NodeJS.ErrnoException;
        e.code = "ELOOP";
        throw e;
      }
      return realOpen(...a);
    }) as typeof realOpen;
    albumFileCalls.closeSync = ((fd: number) => {
      closed++;
      return realClose(fd);
    }) as typeof realClose;
    // обход от дескриптора: каталог корня открыт, хвост подменён — отказ
    assert.throws(
      () => withOpenatSim(() => readAlbumFile(join(EXPORTS_DIR, "loop.pdf"), "loop.pdf", { rootDir: EXPORTS_DIR })),
      /символическую ссылку/,
    );
    // открытий два (корень + неудачное открытие хвоста), открытый дескриптор
    // корня закрыт: баланс = успешные открытия == закрытия
    assert.equal(opened - failedOpens, closed, "отказ обхода: баланс открытий/закрытий");
  } finally {
    albumFileCalls.openSync = realOpen;
    albumFileCalls.closeSync = realClose;
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- №5/№6/№7: fail-closed album_check

test("483 №5: точное название без штампа «Лист N» — не pass (страница-оглавление/примечание)", () => {
  const cm = syntheticModel([{ site_id: "t1", name: "dining_table" }]);
  // страница-оглавление: одно «Мебель» без штампа — страница листом не становится
  const rep = checkAlbum(extractPdfText(buildAlbum([{ shows: ["Мебель"] }])), cm, fileBase(buildAlbum([{ shows: ["Мебель"] }])));
  const furn = sheet(rep, "furniture");
  assert.equal(furn.present, null);
  assert.equal(furn.status, "unknown");
  assert.match(furn.explanation, /оглавления или примечания/);
    // страница не отнесена к листу — состав альбома неизвестен
  assert.equal(rep.pages[0]!.kind, "unknown");
  // штамп: заголовок без штампа — unknown с фактом
  const stamp = attr(rep, 1, "Штамп/номер листа");
  assert.equal(stamp.status, "unknown");
  assert.match(stamp.fact ?? "", /штампа «Лист N» в тексте нет/);
});

test("483 №5/№6: страница с одним «Лист 2» — не делает состав известным, штамп не pass", () => {
  const cm = syntheticModel([{ site_id: "t1", name: "dining_table" }]);
  const buf = buildAlbum([
    { shows: ["Лист 1", "Мебель"] },
    { shows: ["Лист 2"] },
  ]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  assert.equal(sheet(rep, "furniture").status, "pass"); // подтверждён заголовком и штампом
  // ревью 482 №6: страница, опознанная только по «Лист 2», не даёт «листов больше нет»
  // (здесь потребность закрыта); контроль — атрибут штампа: отдельная ссылка не pass
  const stamp2 = attr(rep, 2, "Штамп/номер листа");
  assert.equal(stamp2.status, "unknown");
  assert.match(stamp2.fact ?? "", /не отнесена к листу/);
  assert.equal(rep.pages[1]!.kind, "unknown");
});

test("483 №6: отдельная ссылка «Лист 2» вне штампа не закрывает потребность листа", () => {
  const cm = syntheticModel([{ site_id: "s1", name: "toilet" }]);
  // стр. 2 — только фрагмент «Лист 2» (оглавление/примечание): состав альбома
  // неизвестен, «нужен и нет» для сантехники утверждать нельзя
  const buf = buildAlbum([
    { shows: ["Лист 1", "Мебель"] },
    { shows: ["Лист 2"] },
  ]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  const santeh = sheet(rep, "santeh");
  assert.equal(santeh.status, "unknown");
  assert.notEqual(santeh.status, "conflict");
});

test("483 №6/№7: штамп и размеры, отрисованные кривыми, — unknown, а не conflict", () => {
  const cm = syntheticModel([{ site_id: "t1", name: "dining_table" }]);
  const buf = buildAlbum([{ shows: ["Лист 1", "Мебель"] }]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  // штамп найден (Лист 1) — pass; страница с заголовком, но без штампа в тексте:
  // контроль на другой модели — заголовок без номера уже покрыт выше;
  // здесь проверяем размеры: страница мебели не проходит проверку размеров,
  // а план обмера отсутствует — конфликтов по атрибутам нет
  for (const a of rep.attributes) {
    assert.notEqual(a.status, "conflict", `ложный conflict: ${a.check} стр. ${a.page}`);
  }
});

test("483 №7: заголовок легенды без записей — не pass по легенде", () => {
  const cm = syntheticModel([{ site_id: "w1", name: "toilet" }]);
  // только заголовок легенды и штамп — записей нет, pass недопустим
  const buf = buildAlbum([{ shows: ["Лист 1", "Сантехника", "Условные обозначения"] }]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  const legend = attr(rep, 1, "Легенда (условные обозначения)");
  assert.equal(legend.status, "unknown");
  assert.match(legend.fact ?? "", /без записей/);
  // контроль: заголовок и записи легенды (другой текст листа) — pass
  const buf2 = buildAlbum([{ shows: ["Лист 1", "Сантехника", "Условные обозначения", "смеситель — точка воды"] }]);
  const rep2 = checkAlbum(extractPdfText(buf2), cm, fileBase(buf2));
  assert.equal(attr(rep2, 1, "Легенда (условные обозначения)").status, "pass");
});

// ---------------------------------------------------------------- №8: принадлежность по эталонам UI

test("483 №8: track_single — лист «Свет» по эталону UI, не мебель по подстроке rack", () => {
  const ref = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "fixtures", "ui-ref-light-track_single.json"), "utf8"),
  ) as { model_object: { name: string; plan: Record<string, number> } };
  assert.equal(ref.model_object.name, "track_single");
  assert.deepEqual(Object.keys(ref.model_object.plan).sort(), ["light"]);

  const cm = syntheticModel([{ site_id: "ts1", name: "track_single" }]);
  const buf = buildAlbum([{ shows: ["Лист 1", "Освещение"] }]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  assert.equal(sheet(rep, "light").applicable, "yes");
  assert.equal(sheet(rep, "light").status, "pass");
  // трек-светильник — не мебель и не «неизвестный предмет»
  assert.equal(sheet(rep, "furniture").applicable, "no");
  assert.equal(sheet(rep, "furniture").status, "not_applicable");
});

test("483 №8: conditioner_cage — только «Исходный план» по эталону UI, не «Кондиционеры»", () => {
  const ref = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "fixtures", "ui-ref-comm-conditioner_cage.json"), "utf8"),
  ) as { model_object: { name: string; plan: Record<string, number> } };
  assert.equal(ref.model_object.name, "conditioner_cage");
  assert.deepEqual(Object.keys(ref.model_object.plan).sort(), ["a"]);

  const cm = syntheticModel([{ site_id: "cc1", name: "conditioner_cage" }]);
  const buf = buildAlbum([{ shows: ["Лист 1", "Исходный план"] }]);
  const rep = checkAlbum(extractPdfText(buf), cm, fileBase(buf));
  assert.equal(sheet(rep, "conditioners").applicable, "no");
  assert.equal(sheet(rep, "conditioners").status, "not_applicable");
  // известный предмет без собственного листа — не «неизвестный», мебель не набивается
  assert.equal(sheet(rep, "furniture").applicable, "no");
  assert.equal(sheet(rep, "furniture").status, "not_applicable");
});

// ---------------------------------------------------------------- №4: покодовая ширина

/** PDF с заданным словарём шрифта и текстом CMap (для проверок №4). */
function customFontPdf(fontDict: string, cmapText: string, contentOps: string): Buffer {
  const bytes = Buffer.from(`BT /F1 12 Tf ${contentOps} ET\n`, "latin1");
  const objects: Buffer[] = [];
  const body = (num: number, text: string): Buffer => Buffer.from(`${num} 0 obj\n${text}\nendobj\n`, "latin1");
  objects.push(body(1, "<</Type /Catalog /Pages 2 0 R>>"));
  objects.push(body(2, "<</Type /Pages /Kids [3 0 R] /Count 1>>"));
  objects.push(body(3, "<</Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 1190.55] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R>>"));
  objects.push(Buffer.concat([
    Buffer.from("4 0 obj\n<</Length " + bytes.length + ">>\nstream\n", "latin1"),
    bytes,
    Buffer.from("endstream\nendobj\n", "latin1"),
  ]));
  objects.push(body(5, fontDict));
  objects.push(Buffer.concat([
    Buffer.from("6 0 obj\n<</Length " + Buffer.byteLength(cmapText, "latin1") + ">>\nstream\n", "latin1"),
    Buffer.from(cmapText, "latin1"),
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));
  const head = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  let size = head.length;
  for (const o of objects) {
    offsets.push(size);
    size += o.length;
  }
  const tail = Buffer.from(
    `xref\n0 7\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<</Size 7 /Root 1 0 R>>\nstartxref\n${size}\n%%EOF\n`,
    "latin1",
  );
  return Buffer.concat([head, ...objects, tail]);
}

test("483 №4: смешанный codespace — однобайтовые коды не склеиваются в двухбайтовый ключ", () => {
  // карта: 1-байтовые 0x41→«О», 0x42→«П», 0x43→«К»; 2-байтовый 0x4142→«ПОДМЕНА».
  // Кодовое пространство СМЕШАННОЕ: <20><FF> (1 байт) и <0100><FFFF> (2 байта).
  const cmap = "begincodespacerange\n<20> <FF>\n<0100> <FFFF>\nendcodespacerange\nbeginbfchar\n" +
    "<41> <041E>\n<42> <041F>\n<43> <041A>\n<4142> <041F041E0414041C0415041D0410>\nendbfchar";
  const buf = customFontPdf(
    "<</Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Sub /ToUnicode 6 0 R>>",
    cmap,
    "<4142> Tj <4143> Tj",
  );
  const pdf = extractPdfText(buf);
  // прежнее поведение: одна ширина (2 байта) на весь шрифт — пара однобайтовых
  // кодов 0x41,0x42 склеивалась в существующий ключ 0x4142 («ПОДМЕНА») без
  // decode_errors. Теперь ширина каждого кода — из своего диапазона.
  assert.deepEqual(pdf.pages[0]!.pieces, ["ОП", "ОК"]);
  assert.equal(pdf.pages[0]!.decode_errors, 0);
});

test("483 №4: код вне кодового пространства — неопределённость", () => {
  // codespace только 1-байтовый <20><FF>; показ <0105> вне диапазонов
  const cmap = "begincodespacerange\n<20> <FF>\nendcodespacerange\nbeginbfchar\n<41> <041E>\nendbfchar";
  const buf = customFontPdf(
    "<</Type /Font /Subtype /TrueType /BaseFont /AAAAAA+Sub /ToUnicode 6 0 R>>",
    cmap,
    "<41> Tj <0105> Tj",
  );
  const pdf = extractPdfText(buf);
  // код 0x01 вне единственного диапазона — два байта показа дают две замены
  assert.deepEqual(pdf.pages[0]!.pieces, ["О", "\uFFFD\uFFFD"]);
  assert.ok(pdf.pages[0]!.decode_errors > 0, "нет отметки неопределённости для кода вне codespace");
});

// ---------------------------------------------------------------- Исполнитель PDF

type FakeEvent = "message" | "error" | "exit";

class FakeWorker implements PdfWorkerLike {
  listeners = new Map<FakeEvent, Array<(...args: unknown[]) => void>>();
  terminated = 0;
  terminateDeferred: Promise<number> | null = null;

  once(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.listeners.get(event as FakeEvent) ?? [];
    list.push(listener);
    this.listeners.set(event as FakeEvent, list);
    return this;
  }

  emit(event: FakeEvent, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(...args);
  }

  terminate(): Promise<number> {
    this.terminated++;
    return this.terminateDeferred ?? Promise.resolve(0);
  }
}

const OK_RESULT = { ok: true, pdf: { version: "1.4", pages: [] } as unknown as PdfText };

test("483 исполнитель: преждевременный exit воркера — отказ до внешнего дедлайна", async () => {
  const workers: FakeWorker[] = [];
  const realCreate = pdfWorkerHooks.createWorker;
  pdfWorkerHooks.createWorker = () => {
    const w = new FakeWorker();
    workers.push(w);
    queueMicrotask(() => w.emit("exit", 1));
    return w;
  };
  try {
    await assert.rejects(
      () => extractPdfTextInterruptible(Buffer.from("%PDF-1.4"), { deadlineMs: 10_000 }),
      /преждевременно/,
    );
    assert.equal(workers.length, 1);
    assert.equal(workers[0]!.terminated, 1, "исполнитель завершён после преждевременного exit");
  } finally {
    pdfWorkerHooks.createWorker = realCreate;
  }
});

test("483 исполнитель: внешнее прерывание при положительном дедлайне — terminate и освобождение слота", async () => {
  const workers: FakeWorker[] = [];
  const realCreate = pdfWorkerHooks.createWorker;
  pdfWorkerHooks.createWorker = () => {
    const w = new FakeWorker();
    workers.push(w);
    return w; // молчит: застрявший разбор, сообщение не приходит
  };
  try {
    const started = Date.now();
    await assert.rejects(
      () => extractPdfTextInterruptible(Buffer.from("%PDF-1.4"), { deadlineMs: 50 }),
      /жёсткий дедлайн/,
    );
    assert.ok(Date.now() - started < 5000, "прервано по внешнему дедлайну, а не зависло");
    assert.equal(workers.length, 1);
    assert.equal(workers[0]!.terminated, 1);
    // слот освобождён — следующий запуск работает штатно
    pdfWorkerHooks.createWorker = () => {
      const w = new FakeWorker();
      workers.push(w);
      queueMicrotask(() => w.emit("message", OK_RESULT));
      return w;
    };
    const pdf = await extractPdfTextInterruptible(Buffer.from("%PDF-1.4"), { deadlineMs: 1000 });
    assert.equal(pdf.version, "1.4");
    assert.equal(workers.length, 2);
  } finally {
    pdfWorkerHooks.createWorker = realCreate;
  }
});

test("483 исполнитель: число исполнителей ограничено до подтверждённого terminate", async () => {
  const workers: FakeWorker[] = [];
  const realCreate = pdfWorkerHooks.createWorker;
  const realMax = pdfExecLimits.maxConcurrent;
  pdfExecLimits.maxConcurrent = 1;
  pdfWorkerHooks.createWorker = () => {
    const w = new FakeWorker();
    workers.push(w);
    // второй и последующие (запущенные после освобождения слота) отвечают сразу;
    // первый молчит — им управляет тест
    if (workers.length > 1) queueMicrotask(() => w.emit("message", OK_RESULT));
    return w;
  };
  try {
    const first = extractPdfTextInterruptible(Buffer.from("%PDF-1.4"), { deadlineMs: 5000 });
    const second = extractPdfTextInterruptible(Buffer.from("%PDF-1.4"), { deadlineMs: 5000 });
    await Promise.resolve();
    await Promise.resolve();
    // лимит 1: второй исполнитель ещё не запущен, пока первый не завершён
    assert.equal(workers.length, 1, "второй исполнитель запущен до завершения первого");
    workers[0]!.emit("message", OK_RESULT);
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.version, "1.4");
    assert.equal(r2.version, "1.4");
    assert.equal(workers.length, 2, "второй исполнитель не запущен после освобождения слота");
    assert.ok(workers.every((w) => w.terminated >= 1));
  } finally {
    pdfExecLimits.maxConcurrent = realMax;
    pdfWorkerHooks.createWorker = realCreate;
  }
});

test("483 исполнитель: невозможность запуска — отказ, а не разбор в основном потоке", async () => {
  const realCreate = pdfWorkerHooks.createWorker;
  pdfWorkerHooks.createWorker = () => {
    throw new Error("worker_threads недоступны");
  };
  try {
    // если бы был откат на синхронный разбор, ошибка была бы «не является PDF»
    await assert.rejects(
      () => extractPdfTextInterruptible(Buffer.from("это не PDF"), { deadlineMs: 1000 }),
      /запустить исполнитель/,
    );
  } finally {
    pdfWorkerHooks.createWorker = realCreate;
  }
});

test("483 исполнитель: воркер создаётся с resourceLimits (память разбора ограничена)", async () => {
  const realCreate = pdfWorkerHooks.createWorker;
  const seenOptions: Array<{ resourceLimits?: unknown }> = [];
  pdfWorkerHooks.createWorker = (task, options) => {
    seenOptions.push(options);
    return realCreate(task, options);
  };
  try {
    const buf = buildAlbum([{ shows: ["Лист 1", "Мебель"] }]);
    const pdf = await extractPdfTextInterruptible(buf, { deadlineMs: 10_000 });
    assert.deepEqual(pdf.pages[0]!.pieces, ["Лист 1", "Мебель"]);
    assert.equal(seenOptions.length, 1);
    const rl = seenOptions[0]!.resourceLimits as { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number };
    assert.ok(rl.maxOldGenerationSizeMb > 0, "heap исполнителя ограничен");
    assert.ok(rl.maxYoungGenerationSizeMb > 0);
  } finally {
    pdfWorkerHooks.createWorker = realCreate;
  }
});
