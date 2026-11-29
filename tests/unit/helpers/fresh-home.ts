// Этап 481 (блокер ревью 479): каждый тест, работающий с каталогами состояния
// (exports/plans/backups), выделяет СОБСТВЕННЫЙ временный HOME через freshHome().
// Рекурсивная очистка ОБЩЕГО корня запрещена: очистке подлежит только каталог,
// который данный тест сам выделил (домашний каталог пользователя защищён
// fail-closed гардом в src/config.ts — вне tmp тестовый процесс падает).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setStateHome } from "../../../src/config.ts";

/**
 * Выделить тесту собственный временный HOME и перенаправить на него все
 * каталоги состояния (live-привязки config.ts: HOME_DIR, PLANS_DIR,
 * EXPORTS_DIR, BACKUPS_DIR, …). Возвращает путь каталога — его же тест и
 * удаляет в finally (rmSync(home, { recursive: true, force: true })).
 */
export function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "remplanner-test-home-"));
  setStateHome(dir);
  return dir;
}
