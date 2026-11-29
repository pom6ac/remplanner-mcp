import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpError } from "./errors.ts";
import { ensurePrivateDir } from "./fs-safe.ts";

/**
 * Общая политика «корневого каталога» файловых инструментов MCP (B3/B4, аудита 65;
 * вынесено из src/server/tools-projects.ts на этапе 433): путь инструмента —
 * ОТНОСИТЕЛЬНО корня (plans для .plan, exports для PDF/PNG), абсолютный путь
 * принимается только внутри корня. Отказ (INVALID_ARGUMENT) при выходе за корень
 * (`..`, внешний symlink внутрь корня — ревью 222 №1), symlink в любом
 * существующем компоненте пути, на сам файл и на корень (до любых
 * mkdir/chmod — ревью 214 №1; каталог состояния приложения symlink-ом быть
 * может — ревью 216 №11), расширении кроме разрешённого, пустом имени, нулевом
 * байте, пути вида `~/…`. Корень создаётся при первом использовании
 * (0700, ensurePrivateDir — вызывающая сторона).
 */

/** Путь для сообщения об ошибке (M3 ревью 150): абсолютный путь пользователя
 * наружу не идёт — только basename; относительный показывается как задан. */
export function shownPath(p: string): string {
  return /^([A-Za-z]:[\\/]|\/)/.test(p) ? basename(p) : p;
}

/**
 * Ожидаемые ошибки пользователя у файловых операций (M3 ревью 150): файл не
 * найден, нет доступа, это каталог, битый JSON, не тот формат — McpError с
 * понятным текстом, а не нейтральное «внутренняя ошибка: Error (ERR-…)».
 * Прочие ошибки пробрасываются как есть (неожиданные, сериализует errorToPayload).
 * Для export (m10 ревью 152) ENOENT/ENOTDIR — это отсутствующий каталог назначения,
 * а не файл: «путь не найден».
 */
export function planFileError(e: unknown, p: string, kind: "import" | "export" = "import"): McpError {
  const shown = shownPath(p);
  const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return kind === "export"
      ? new McpError("NOT_FOUND", `путь не найден: ${shown}`)
      : new McpError("NOT_FOUND", `файл не найден: ${shown}`);
  }
  if (code === "EACCES" || code === "EPERM") {
    return new McpError("INVALID_ARGUMENT", `нет доступа к файлу: ${shown}`);
  }
  if (code === "EISDIR") {
    return new McpError("INVALID_ARGUMENT", `путь указывает на каталог, а не файл: ${shown}`);
  }
  // ревью 214 №4: ожидаемые ошибки пользователя — понятный отказ, а не INTERNAL
  if (code === "ENAMETOOLONG") {
    return new McpError("INVALID_ARGUMENT", `слишком длинное имя пути: ${shown}`);
  }
  if (code === "EEXIST") {
    return new McpError("INVALID_ARGUMENT", `файл или каталог с таким именем уже существует: ${shown}`);
  }
  if (code === "ELOOP") {
    return new McpError("INVALID_ARGUMENT", `путь содержит символическую ссылку, операция отклонена: ${shown}`);
  }
  if (code === "ERR_INVALID_ARG_VALUE") {
    return new McpError("INVALID_ARGUMENT", `недопустимое значение пути: ${shown}`);
  }
  if (e instanceof SyntaxError) {
    return new McpError("INVALID_ARGUMENT", `файл не является JSON модели: ${shown}`);
  }
  if (e instanceof RangeError) {
    return new McpError("INVALID_ARGUMENT", `JSON слишком глубоко вложен: ${shown}`);
  }
  return e as McpError;
}

/**
 * Ревью 222 №1 (регрессия против 633b9bb): realpath всего кандидата разрешал
 * ВСЕ символические ссылки существующего префикса — принимались внешняя ссылка
 * внутрь корня и внутренняя ссылка, заданная реальным путём. Теперь ссылки
 * разрешаются только в префиксе пути ДО корня: последние k компонентов
 * кандидата берутся лексически, где realpathSync(префикс без них) === realRoot.
 * Такого префикса нет — отказ «выходит за корень» (внешняя ссылка внутрь корня).
 * Хвост внутри корня проверяет прежний цикл lstat (symlink в хвосте — отказ,
 * как в #33), а операция идёт по join(realRoot, rel), а не по пути через
 * внешнюю ссылку. Позитив №15 (абсолютный путь через реальную цель
 * symlink-каталога состояния) и системные псевдонимы префикса
 * (/tmp → /private/tmp) продолжают работать.
 */
const OUTSIDE_ROOT_MSG = (label: string, shown: string): string =>
  `путь выходит за корень ${label} (.. и пути вне корня запрещены): ${shown}`;

/**
 * Внутри ли p корня root (строго, сам корень — нет). Ревью 214 №5: `..` проверяется
 * с разделителем (`rel === ".."` или `rel.startsWith(".." + sep)`), иначе имя вида
 * `..kitchen.plan` внутри корня получает ложный отказ «выходит за корень».
 */
const containsInside = (root: string, p: string): boolean => {
  const rel = relative(root, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

/**
 * Ревью 214 №1, уточнено ревью 216 №11 (решение координатора): корень не может
 * быть символической ссылкой — проверка lstat выполняется ДО ensurePrivateDir:
 * mkdir/chmod идут по ссылке и меняют внешний каталог ещё до проверок пути
 * (chmod 0700 на цели ссылки — побочный эффект даже при отклонённом запросе).
 * Каталог состояния приложения быть ссылкой МОЖЕТ — это доверенная настройка
 * пользователя; корень считается от реального пути.
 */
function rejectSymlinkRoots(root: string, label: string): void {
  try {
    if (lstatSync(root).isSymbolicLink()) {
      throw new McpError("INVALID_ARGUMENT", `корень ${label} — символическая ссылка, операция отклонена`);
    }
  } catch (e) {
    if (e instanceof McpError) throw e;
    // нет каталога — его создаст ensurePrivateDir; прочее (ENAMETOOLONG и т.п.) — как есть
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export type ResolvedRootedPath = {
  /** абсолютный путь внутри реального корня: join(realRoot, relative) */
  absolute: string;
  /** путь относительно корня, как его задал пользователь (нормализован) */
  relative: string;
  /** realpath корня — для повторных TOCTOU-проверок перед операцией (ревью 214 №3) */
  realRoot: string;
};

export type RootedPathOptions = {
  /** обязательное расширение файла (".plan", ".pdf", ".png") */
  ext: string;
  /** имя корня для текстов ошибок ("plans", "exports") */
  label: string;
  /**
   * Создавать ли корень (mkdir 0700 + chmod). По умолчанию true — пишущие
   * инструменты. Для read-only инструментов (album_check) — false: чтение
   * отсутствующего файла не должно создавать каталог exports и менять права
   * существующего и родительского каталога состояния (ревью 474 №2) — это
   * побочный эффект, противоречащий readOnlyHint.
   */
  create?: boolean;
};

/**
 * Общая политика корневого каталога (ранее — resolvePlanPath этапа 213, B3
 * аудита 65; на этапе 433 параметризована корнем, расширением и именем для
 * текстов ошибок). Поведение для plans/.plan сохранено дословно — все ревью
 * 214/216/218/222/226 закреплены тестами plans-root.test.ts.
 */
export function resolveRootedPath(input: string, root: string, opts: RootedPathOptions): ResolvedRootedPath {
  const { ext, label } = opts;
  const shown = shownPath(input);
  if (input.trim() === "") {
    throw new McpError("INVALID_ARGUMENT", `путь к файлу пустой`);
  }
  if (input.includes("\0")) {
    // ревью 214 №4: нулевой байт отклоняем явно, а не через INTERNAL
    throw new McpError("INVALID_ARGUMENT", `путь содержит нулевой байт: ${shown}`);
  }
  if (/^~/.test(input)) {
    // ревью 214 №6, расширено 216 №12: `~/x.ext` и `~user/x.ext` молча
    // создавали каталог с именем `~`/`~user` в корне; отклоняем любой ведущий
    // `~` с подсказкой, что путь задаётся относительно каталога корня
    throw new McpError("INVALID_ARGUMENT", `путь должен быть относительно каталога ${label} (~ в начале пути не поддерживается): ${shown}`);
  }
  if (basename(input).toLowerCase() === ext) {
    // ревью 214 №6: имя файла сравнивается без учёта регистра, как и расширение
    throw new McpError("INVALID_ARGUMENT", "путь без имени файла: " + shown);
  }
  if (!input.toLowerCase().endsWith(ext)) {
    throw new McpError("INVALID_ARGUMENT", `расширение файла должно быть ${ext}: ${shown}`);
  }
  // ревью 216 №9: подготовка корня (проверка symlink, mkdir 0700, realpath) —
  // те же ожидаемые ошибки пользователя, понятный INVALID_ARGUMENT вместо INTERNAL.
  // Ревью 474 №2: read-only режим (create: false) — только проверки, без
  // mkdir/chmod: чтение отсутствующего файла не создаёт каталог и не чинит права.
  let realRoot: string;
  try {
    rejectSymlinkRoots(root, label);
    if (opts.create !== false) ensurePrivateDir(root);
    realRoot = realpathSync(root);
  } catch (e) {
    if (e instanceof McpError) throw e;
    // ревью 218 №16: причина на стадии подготовки — в самом корне, а не в
    // запрошенном файле; единый текст без имени пути пользователя (и без
    // абсолютного пути корня)
    const code = (e as NodeJS.ErrnoException).code;
    throw new McpError("INVALID_ARGUMENT", `каталог ${label} недоступен (${code ?? "ошибка файловой системы"})`);
  }
  // resolve принимает и относительный (к корню), и абсолютный вход;
  // абсолютный вне корня сразу даёт rel с ".."
  const candidate = resolve(root, input);
  // ревью 214 №5: containment через relative с разделителем (см. containsInside).
  // Ревью 218 №15: если каталог состояния — symlink, абсолютный путь, заданный
  // через реальную цель (realpath(HOME)/label/…), указывает на тот же каталог —
  // принимаем и по реальному корню, иначе ложный отказ «выходит за корень».
  // Ревью 222 №1: ссылки за пределами корня разрешает подъём по префиксу
  // (см. OUTSIDE_ROOT_MSG), внутри корня ссылок быть не должно — lstat ниже.
  // Ревью 226 №1: совпадающих префиксов может быть несколько (ссылка внутри
  // корня на сам корень, label/sub/back → label); берём САМЫЙ КОРОТКИЙ —
  // тогда ссылка на сам корень остаётся в хвосте и ловится циклом lstat,
  // как на 633b9bb
  const insideLexical = containsInside(root, candidate);
  let rel: string;
  let absolute: string;
  if (insideLexical) {
    rel = relative(root, candidate);
    absolute = candidate;
  } else {
    // ревью 222 №1: подъём по префиксу кандидата — ссылки разрешаются только
    // ДО корня; хвост остаётся лексическим и проверяется циклом lstat ниже
    let matchTail: string[] | undefined;
    let tail: string[] = [];
    let prefix = candidate;
    for (;;) {
      let real: string | undefined;
      try {
        real = realpathSync(prefix);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        // ревью 222 №2: циклическая ссылка (ELOOP) и прочие ошибки ФС на
        // существующем префиксе — понятный отказ, а не INTERNAL (сырое
        // исключение уносило абсолютный путь в stderr сервера)
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw new McpError("INVALID_ARGUMENT", OUTSIDE_ROOT_MSG(label, shown));
        }
      }
      if (real !== undefined && real === realRoot) {
        // совпадение запоминаем, подъём продолжается: более короткий (верхний)
        // префикс оставит в хвосте больше компонентов — включая ссылки на сам
        // корень — для цикла lstat
        matchTail = [...tail];
      }
      const parent = dirname(prefix);
      if (parent === prefix) {
        // корень ФС: совпадений не было — путь вне корня; иначе берём хвост
        // самого короткого совпадающего префикса
        if (matchTail === undefined) {
          throw new McpError("INVALID_ARGUMENT", OUTSIDE_ROOT_MSG(label, shown));
        }
        tail = matchTail;
        break;
      }
      tail.push(basename(prefix));
      prefix = parent;
    }
    rel = join(...tail.reverse());
    absolute = join(realRoot, rel);
  }
  // symlink в любом существующем компоненте пути (от корня до файла) — отказ;
  // несуществующий хвост пропускаем (его создаст export), ENOTDIR — как ENOENT
  let deepest = insideLexical ? root : realRoot;
  for (const part of rel.split(sep)) {
    const cur = join(deepest, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") break;
      // ревью 214 №4: ENAMETOOLONG и подобные — понятный отказ
      throw planFileError(e, input);
    }
    if (st.isSymbolicLink()) {
      throw new McpError("INVALID_ARGUMENT", `путь содержит символическую ссылку, операция отклонена: ${shown}`);
    }
    deepest = cur;
  }
  // realpath каждого существующего компонента — внутри realpath корня
  // (страховка от mount/symlink-трюков на уровне ФС)
  let realDeepest: string;
  try {
    realDeepest = realpathSync(deepest);
  } catch (e) {
    throw planFileError(e, input);
  }
  if (realDeepest !== realRoot && !containsInside(realRoot, realDeepest)) {
    throw new McpError("INVALID_ARGUMENT", `реальный путь выходит за корень ${label}: ${shown}`);
  }
  return { absolute, relative: rel, realRoot };
}

/**
 * Точка инъекции для тестов TOCTOU-обработчиков (ревью 218 №13): ESM-namespace
 * node:fs не патчится, тесты подменяют realpathSync здесь — подмена каталога
 * выполняется ровно между resolveRootedPath и проверкой в обработчике. Продовый
 * код поле не трогает; по умолчанию — системная функция.
 */
export const fsCheckCalls: { realpathSync: typeof realpathSync } = { realpathSync };

/**
 * Ревью 214 №3 (TOCTOU): между resolveRootedPath и операцией локальный процесс
 * того же пользователя мог подменить подкаталог на ссылку. Повторная проверка —
 * realpath каталога назначения всё ещё внутри реального корня. Отсутствующий
 * каталог назначения не пропускается (ревью 218 №14): проверяется realpath
 * ближайшего существующего предка — иначе export успел бы создать подкаталог
 * снаружи по подменённой ссылке (ensurePrivateDir идёт до второй проверки),
 * и снаружи оставался бы пустой каталог. Исчезновение самого корня (ENOENT на
 * realRoot) — отказ (ревью 222 №4): проверка поднимается к ближайшему
 * существующему предку, а его realpath уже вне корня — ответ «реальный путь
 * выходит за корень». Поведение fail-closed: пересоздание корня
 * посредине операции не допускается, операцию нужно повторить.
 */
export function assertRootedDirStillInside(res: ResolvedRootedPath, label: string): void {
  let probe = dirname(res.absolute);
  for (;;) {
    let real: string;
    try {
      real = fsCheckCalls.realpathSync(probe);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && probe !== res.realRoot) {
        const parent = dirname(probe);
        if (parent === probe) throw planFileError(e, res.relative);
        probe = parent;
        continue;
      }
      throw planFileError(e, res.relative);
    }
    if (real !== res.realRoot && !containsInside(res.realRoot, real)) {
      throw new McpError("INVALID_ARGUMENT", `реальный путь выходит за корень ${label}: ${res.relative}`);
    }
    return;
  }
}
