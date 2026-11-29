import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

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
 * realpath каталога с подъёмом к ближайшему существующему предку (этап 483,
 * блокер ревью 482): сам каталог состояния может ещё не существовать, а `..`
 * и символические ссылки обязаны разрешаться ДО сравнения с доверенной базой —
 * строкового префикса недостаточно (путь с `..` или ссылкой внутри tmp может
 * физически указывать наружу). Несуществующий хвост не может содержать ссылок,
 * поэтому присоединяется лексически к realpath существующего префикса.
 */
function realPathDeep(dir: string): string {
  let cur = resolve(dir);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      const parent = dirname(cur);
      if (parent === cur) throw e; // дошли до корня ФС — вне tmp, отказ ниже
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Fail-closed гард тестового каталога состояния (этап 481, блокер ревью 479;
 * ревизия 483 — блокер ревью 482): в тестовом контексте каталог состояния обязан
 * лежать ВО ВРЕМЕННОМ каталоге ОС, причём принадлежность проверяется по realpath
 * (с разрешением `..` и символических ссылок), а не строковым префиксом: путь с
 * компонентом перехода к родителю или ссылкой внутри tmp мог пройти строковую
 * проверку, физически указывая за пределы tmp. Процесс, который при тестах
 * указывает на настоящий ~/.remplanner-mcp или на каталог вне tmp, падает сразу —
 * рекурсивная очистка в тесте не может задеть ни домашний каталог пользователя,
 * ни соседние данные.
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
  const realDir = realPathDeep(dir);
  const bases = new Set<string>([tmpdir()]);
  try {
    bases.add(realpathSync(tmpdir()));
  } catch {
    // нет tmp — проверка ниже всё равно провалится
  }
  const insideTmp = [...bases].some((base) => {
    let realBase: string;
    try {
      realBase = realPathDeep(base);
    } catch {
      return false;
    }
    return realDir === realBase || realDir.startsWith(realBase + sep);
  });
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

/** Производные каталоги состояния (этап 483): единая точка построения — гард проверяет каждый. */
function derivedPaths(home: string): {
  CREDENTIALS_PATH: string;
  STATE_PATH: string;
  STATE_ANON_PATH: string;
  CACHE_DIR: string;
  RENDERS_DIR: string;
  BACKUPS_DIR: string;
  PLANS_DIR: string;
  EXPORTS_DIR: string;
} {
  return {
    CREDENTIALS_PATH: join(home, "credentials.env"),
    STATE_PATH: join(home, "state.json"),
    STATE_ANON_PATH: join(home, "state.anon.json"),
    CACHE_DIR: join(home, "cache"),
    RENDERS_DIR: join(home, "renders"),
    BACKUPS_DIR: join(home, "backups"),
    PLANS_DIR: join(home, "plans"),
    EXPORTS_DIR: join(home, "exports"),
  };
}

// гард на загрузке: сам HOME_DIR и КАЖДЫЙ производный каталог (ревью 482 —
// realpath с разрешением `..` и symlink сравнивается с доверенной tmp-базой)
const initialDerived = derivedPaths(HOME_DIR);
guardStateHome(HOME_DIR);
for (const p of Object.values(initialDerived)) guardStateHome(p);

export let CREDENTIALS_PATH = initialDerived.CREDENTIALS_PATH;
export let STATE_PATH = initialDerived.STATE_PATH;
export let STATE_ANON_PATH = initialDerived.STATE_ANON_PATH;
export let CACHE_DIR = initialDerived.CACHE_DIR;
export let RENDERS_DIR = initialDerived.RENDERS_DIR;
export let BACKUPS_DIR = initialDerived.BACKUPS_DIR;
/**
 * B3 (аудит 65, решение пользователя): корень файлов .plan для
 * project_export_plan/project_import_plan — рядом с backups/renders.
 * Пути инструментов интерпретируются относительно этого каталога.
 */
export let PLANS_DIR = initialDerived.PLANS_DIR;

/**
 * Этап 433: корень экспорта чертёжных файлов (project_export_pdf /
 * project_export_png) — рядом с plans/renders. Пути out_path интерпретируются
 * относительно этого каталога (та же политика B3/B4 — src/paths-root.ts).
 */
export let EXPORTS_DIR = initialDerived.EXPORTS_DIR;

/**
 * Этап 481 (блокер ревью 479): переназначить каталог состояния (для тестов —
 * tests/unit/helpers/fresh-home.ts: каждый тест работает в СВОЁМ временном
 * HOME, очистке подлежит только каталог, который тест сам выделил).
 * Гард fail-closed применяется к новому значению так же, как при загрузке.
 * Ревизия 483 (ревью 482): проверка выполняется ДО любых присваиваний —
 * после перехваченного исключения экспортируемые пути не расходятся, env
 * и HOME_DIR остаются прежними.
 */
export function setStateHome(dir: string): void {
  const next = dir.trim() !== "" ? dir : REAL_HOME_DIR;
  const candidate = derivedPaths(next);
  guardStateHome(next);
  for (const p of Object.values(candidate)) guardStateHome(p);
  process.env["REMPLANNER_HOME"] = dir;
  HOME_DIR = next;
  CREDENTIALS_PATH = candidate.CREDENTIALS_PATH;
  STATE_PATH = candidate.STATE_PATH;
  STATE_ANON_PATH = candidate.STATE_ANON_PATH;
  CACHE_DIR = candidate.CACHE_DIR;
  RENDERS_DIR = candidate.RENDERS_DIR;
  BACKUPS_DIR = candidate.BACKUPS_DIR;
  PLANS_DIR = candidate.PLANS_DIR;
  EXPORTS_DIR = candidate.EXPORTS_DIR;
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
