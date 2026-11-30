// 505 №2/№3 (blockers): разведочные пробы удаляются после использования;
// вывод живых проб 503/504 — только белый список (метки маршрутов, коды,
// счётчики, совпадения да/нет) — без фрагментов HTML и сообщений исключений
// сайта. Закрепляет гигиену проб фикс-раунда PR #74.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const PROBES = join(ROOT, "scripts/probes");

test("505 №2/№3: разведочные пробы 504 удалены из ветки после использования", () => {
  for (const gone of ["504-cookie-switch-diag.ts", "504-browser-transition.ts"]) {
    assert.ok(!existsSync(join(PROBES, gone)), `разведочная проба ${gone} осталась в репо (правило: удаляются после использования)`);
  }
});

// 508 №2 (major): разовые диагностические пробы 503-listing-diag и
// 504-binding-recon печатали исходный floor_id из HTML (вторая сохраняла его
// в файл) — внешняя строка в data-floor_id ушла бы в лог дословно. Их
// разведочные данные зафиксированы в отчётах 503/504 — пробы удалены
// (правило: разведочные пробы удаляются после использования).
test("508 №2: пробы 503-listing-diag и 504-binding-recon удалены после использования", () => {
  for (const gone of ["503-listing-diag.ts", "504-binding-recon.ts"]) {
    assert.ok(!existsSync(join(PROBES, gone)), `разведочная проба ${gone} осталась в репо (правило: удаляются после использования)`);
  }
});

test("505 №2: проба 503-windows-live не печатает сообщения исключений и сырые ответы", () => {
  const src = readFileSync(join(PROBES, "503-windows-live.ts"), "utf8");
  assert.ok(!/\.message/.test(src), "проба печатает e.message — сообщение сайта может нести URL с токенами");
  assert.ok(!/String\(e/.test(src), "проба печатает строковую форму исключения");
  // в catch наружу идёт только ИМЯ ошибки (и код McpError в лог), не текст
  assert.ok(src.includes("console.error(`ERROR: ${e instanceof Error ? e.name : \"ошибка\"}`)"), "в catch печатается не только имя ошибки");
  // сырое тело сайта не пишется на диск и не печатается
  assert.ok(!/res\.text\(\)\s*[,)]/.test(src), "проба выводит сырое тело ответа");
});

test("505 №2: проба 503-windows-live пишет только в белый лог .orca-reports/tmp", () => {
  const src = readFileSync(join(PROBES, "503-windows-live.ts"), "utf8");
  assert.ok(src.includes('.orca-reports/tmp'), "лог вне белого каталога");
  assert.ok(src.includes("probeWriteEnv"), "ID объекта/плана не из env");
});

test("505 №8: проба 503-windows-live содержит сценарий повтора при открытом редакторе", () => {
  const src = readFileSync(join(PROBES, "503-windows-live.ts"), "utf8");
  assert.ok(src.includes("reopen-editor"), "нет сценария повторного открытия при открытом редакторе");
});
