import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";

export const BASE_URL = "https://remplanner.ru";

// Каталог состояния. REMPLANNER_HOME — переопределение для тестов: снимки/рендеры
// и состояние пишутся во временный каталог, а не в домашний (EPERM в песочницах).
const REAL_HOME_DIR = join(homedir(), ".remplanner-mcp");
const homeFromEnv = (): string => {
  const override = process.env["REMPLANNER_HOME"];
  return override && override.trim() !== "" ? override : REAL_HOME_DIR;
};
// Тестовый контекст (npm test ставит REMPLANNER_TEST через tests/setup.ts;
// node:test сам выставляет NODE_TEST_CONTEXT; NODE_ENV=test — для отладочных прогонов).
const testContext =
  process.env["NODE_TEST_CONTEXT"] !== undefined ||
  process.env["REMPLANNER_TEST"] === "1" ||
  process.env["NODE_ENV"] === "test";

/**
 * Fail-closed гард тестового каталога состояния (этап 481, блокер ревью 479):
 * в тестовом контексте каталог состояния обязан лежать ВО ВРЕМЕННОМ каталоге ОС.
 * Процесс, который при тестах указывает на настоящий ~/.remplanner-mcp или на
 * произвольный каталог вне tmp, падает сразу — рекурсивная очистка в тесте не
 * может задеть ни домашний каталог пользователя, ни соседние данные.
 */
function guardStateHome(dir: string): void {
  if (!testContext) return;
  if (dir === REAL_HOME_DIR) {
    throw new Error(
      "тестовый процесс указывает на настоящий ~/.remplanner-mcp — состояние тестов обязано " +
        "быть изолировано: запускайте тесты через npm test (tests/setup.ts выставляет REMPLANNER_HOME) " +
        "или задайте REMPLANNER_HOME вручную",
    );
  }
  const tmpBases = [tmpdir()];
  try {
    tmpBases.push(realpathSync(tmpdir()));
  } catch {
    // нет tmp — проверка ниже всё равно провалится
  }
  const insideTmp = tmpBases.some((base) => dir === base || dir.startsWith(base + sep));
  if (!insideTmp) {
    throw new Error(
      "тестовый процесс указывает каталог состояния вне временного каталога ОС " +
        `(${dir}) — тесты обязаны работать в изолированном временном HOME ` +
        "(npm test / tests/setup.ts, либо helpers/fresh-home.ts)",
    );
  }
}

// Живые привязки (export let): setStateHome() переназначает каталог состояния
// между тестами, импортёры (fs-safe, export, tools-album, тесты) видят новые
// значения при обращении — без повторного импорта.
export let HOME_DIR = homeFromEnv();
guardStateHome(HOME_DIR);

export let CREDENTIALS_PATH = join(HOME_DIR, "credentials.env");
export let STATE_PATH = join(HOME_DIR, "state.json");
export let STATE_ANON_PATH = join(HOME_DIR, "state.anon.json");
export let CACHE_DIR = join(HOME_DIR, "cache");
export let RENDERS_DIR = join(HOME_DIR, "renders");
export let BACKUPS_DIR = join(HOME_DIR, "backups");
/**
 * B3 (аудит 65, решение пользователя): корень файлов .plan для
 * project_export_plan/project_import_plan — рядом с backups/renders.
 * Пути инструментов интерпретируются относительно этого каталога.
 */
export let PLANS_DIR = join(HOME_DIR, "plans");

/**
 * Этап 433: корень экспорта чертёжных файлов (project_export_pdf /
 * project_export_png) — рядом с plans/renders. Пути out_path интерпретируются
 * относительно этого каталога (та же политика B3/B4 — src/paths-root.ts).
 */
export let EXPORTS_DIR = join(HOME_DIR, "exports");

/**
 * Этап 481 (блокер ревью 479): переназначить каталог состояния (для тестов —
 * tests/unit/helpers/fresh-home.ts: каждый тест работает в СВОЁМ временном
 * HOME, очистке подлежит только каталог, который тест сам выделил).
 * Гард fail-closed применяется к новому значению так же, как при загрузке.
 */
export function setStateHome(dir: string): void {
  process.env["REMPLANNER_HOME"] = dir;
  HOME_DIR = dir.trim() !== "" ? dir : REAL_HOME_DIR;
  guardStateHome(HOME_DIR);
  CREDENTIALS_PATH = join(HOME_DIR, "credentials.env");
  STATE_PATH = join(HOME_DIR, "state.json");
  STATE_ANON_PATH = join(HOME_DIR, "state.anon.json");
  CACHE_DIR = join(HOME_DIR, "cache");
  RENDERS_DIR = join(HOME_DIR, "renders");
  BACKUPS_DIR = join(HOME_DIR, "backups");
  PLANS_DIR = join(HOME_DIR, "plans");
  EXPORTS_DIR = join(HOME_DIR, "exports");
}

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
