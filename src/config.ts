import { homedir } from "node:os";
import { join } from "node:path";

export const BASE_URL = "https://remplanner.ru";

// Каталог состояния. REMPLANNER_HOME — переопределение для тестов: снимки/рендеры
// и состояние пишутся во временный каталог, а не в домашний (EPERM в песочницах).
const homeOverride = process.env["REMPLANNER_HOME"];
const REAL_HOME_DIR = join(homedir(), ".remplanner-mcp");
export const HOME_DIR =
  homeOverride && homeOverride.trim() !== "" ? homeOverride : REAL_HOME_DIR;
// Guard (ревью v0.1.1-r2 R2-1): тестовый процесс (npm test ставит REMPLANNER_HOME
// через tests/setup.ts до этого импорта) с реальным ~/.remplanner-mcp — ошибка сразу,
// а не тихая запись бэкапов/состояния в домашний каталог пользователя.
const testContext =
  process.env["NODE_TEST_CONTEXT"] !== undefined || process.env["REMPLANNER_TEST"] === "1";
if (testContext && HOME_DIR === REAL_HOME_DIR) {
  throw new Error(
    "тестовый процесс указывает на настоящий ~/.remplanner-mcp — состояние тестов обязано " +
      "быть изолировано: запускайте тесты через npm test (tests/setup.ts выставляет REMPLANNER_HOME) " +
      "или задайте REMPLANNER_HOME вручную",
  );
}
export const CREDENTIALS_PATH = join(HOME_DIR, "credentials.env");
export const STATE_PATH = join(HOME_DIR, "state.json");
export const STATE_ANON_PATH = join(HOME_DIR, "state.anon.json");
export const CACHE_DIR = join(HOME_DIR, "cache");
export const RENDERS_DIR = join(HOME_DIR, "renders");
export const BACKUPS_DIR = join(HOME_DIR, "backups");
/**
 * B3 (аудит 65, решение пользователя): корень файлов .plan для
 * project_export_plan/project_import_plan — рядом с backups/renders.
 * Пути инструментов интерпретируются относительно этого каталога.
 */
export const PLANS_DIR = join(HOME_DIR, "plans");

/**
 * Этап 433: корень экспорта чертёжных файлов (project_export_pdf /
 * project_export_png) — рядом с plans/renders. Пути out_path интерпретируются
 * относительно этого каталога (та же политика B3/B4 — src/paths-root.ts).
 */
export const EXPORTS_DIR = join(HOME_DIR, "exports");

/** Пауза между запросами к сайту, мс (≤ 30 запросов в минуту). */
export const MIN_REQUEST_INTERVAL_MS = 2100;
/** Минимальный интервал между сохранениями, мс (design §3: ≤ 1 сохранения в 5 с). */
export const SAVE_INTERVAL_MS = 5100;
/** Таймауты HTTP-запросов, мс. */
export const HTTP_TIMEOUT_MS = 30_000;
/** Таймауты браузерных операций, мс. */
export const BROWSER_TIMEOUT_MS = 30_000;
/** Закрытие браузера после простоя, мс. */
export const BROWSER_IDLE_CLOSE_MS = 10 * 60_000;
/** Повторный вход не чаще, чем раз в 10 минут. */
export const RELOGIN_COOLDOWN_MS = 10 * 60_000;

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Этап 489: apply мастера щитка (`shield_auto_build` mode:"apply") деструктивен
 * и живьём не верифицирован — по умолчанию ОТКЛЮЧЁН: сервер отвечает
 * NOT_LIVE_VERIFIED ДО любых изменений модели. Включается только явной
 * переменной окружения сервера REMPLANNER_ENABLE_SHIELD_APPLY=1
 * (экспериментально). mode:"preview" выключение не трогает.
 */
export function shieldApplyEnabled(): boolean {
  return process.env["REMPLANNER_ENABLE_SHIELD_APPLY"] === "1";
}
